import { ConfigManager } from '../config/ConfigManager';
import { createHash } from 'crypto';
import { machineId } from 'node-machine-id';
import axios from 'axios';
import ora from 'ora';
import os from 'os';
import { DeviceEnrollmentError, requestDeviceEnrollment } from '../files/DeviceEnrollment';

/**
 * Init command options
 */
export interface InitCommandOptions {
  /** Server URL */
  serverUrl: string;
  /** Force re-initialization */
  force?: boolean;
  /** Allowed directories */
  allowedDirs?: string[];
  /** Request device-key approval by default; false explicitly selects legacy binding. */
  withFiles?: boolean;
}

/**
 * Init command result
 */
export interface InitCommandResult {
  success: boolean;
  bindingCode?: string;
  deviceId?: string;
  error?: string;
  keyEnrollmentRequested?: boolean;
}

async function deviceIdForInit(config: ConfigManager): Promise<string> {
  const platform = os.platform();
  if (platform !== 'linux') return `dev_${platform}_${(await machineId()).slice(0, 12)}`;

  // A new binding code must keep the ID that selects the existing device key.
  if (config.has('deviceId')) {
    const saved: unknown = config.get('deviceId');
    if (typeof saved !== 'string' || !/^[a-zA-Z0-9_-]{1,200}$/.test(saved)) {
      throw new Error('Invalid saved device ID. Check the local configuration before re-initializing.');
    }
    return saved;
  }

  const uid = process.geteuid?.();
  if (uid === undefined || !Number.isSafeInteger(uid) || uid < 0) {
    throw new Error('Cannot determine the effective Linux UID for device initialization.');
  }
  // Keep retries deterministic without putting the login name or UID on the wire.
  const digest = createHash('sha256').update(`remote-cli-linux-user-v1\n${await machineId()}\n${uid}`).digest('hex');
  return `dev_linux_u${digest.slice(0, 24)}`;
}

/**
 * Initialize the CLI and request binding code from server
 */
export async function initCommand(
  options: InitCommandOptions
): Promise<InitCommandResult> {
  const withFiles = options.withFiles !== false;
  const spinner = ora('Initializing remote CLI...').start();

  try {
    // Validate server URL
    if (!isValidUrl(options.serverUrl)) {
      spinner.fail('Invalid server URL');
      return {
        success: false,
        error: 'Invalid server URL format',
      };
    }

    const config = await ConfigManager.initialize();

    // Check if already initialized
    if (config.has('deviceId') && !options.force) {
      const existingDeviceId = config.get('deviceId');
      spinner.fail('Device already initialized');
      return {
        success: false,
        error: `Device already initialized with ID: ${existingDeviceId}. Use --force to re-initialize.`,
      };
    }

    let deviceId: string;
    try {
      deviceId = await deviceIdForInit(config);
    } catch (error) {
      spinner.fail('Failed to generate device ID');
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Failed to generate device ID',
      };
    }

    // Request binding code from server
    spinner.text = 'Requesting binding code from server...';

    let bindingCode: string;
    if (withFiles) {
      ({ bindingCode } = await requestDeviceEnrollment({
        configDir: config.getConfigDir(), serverUrl: options.serverUrl, deviceId, deviceName: os.hostname(),
      }));
    } else {
      let response;
      try {
        response = await axios.post(
          `${options.serverUrl}/api/bind/request`,
          {
            deviceId,
            deviceName: os.hostname(),
            platform: os.platform(),
          },
          {
            timeout: 10000,
          }
        );
      } catch (error) {
        spinner.fail('Failed to connect to server');
        return {
          success: false,
          error: error instanceof Error ? error.message : 'Network error',
        };
      }

      // Check server response
      if (!response.data.success) {
        spinner.fail('Server error');
        return {
          success: false,
          error: response.data.error || 'Server returned error',
        };
      }

      bindingCode = response.data.bindingCode;
    }

    // Save configuration
    await config.set('deviceId', deviceId);
    await config.set('serverUrl', options.serverUrl);
    await config.set('files.autoEnroll', withFiles);

    // Set allowed directories
    const allowedDirs = options.allowedDirs || [
      os.homedir(),
    ];
    await config.set('security.allowedDirectories', allowedDirs);

    spinner.succeed(withFiles ? 'Key enrollment requested; Feishu approval is still required.' : 'Initialization successful!');

    return {
      success: true,
      bindingCode,
      deviceId,
      ...(withFiles ? { keyEnrollmentRequested: true } : {}),
    };
  } catch (error) {
    spinner.fail('Initialization failed');
    return {
      success: false,
      error: withFiles
        ? error instanceof DeviceEnrollmentError
          ? `${error.message} To initialize without requesting file-key approval, explicitly retry with --without-files.`
          : 'Initialization failed. Check local configuration storage and retry with --force; any saved device key will be reused.'
        : error instanceof Error ? error.message : 'Unknown error',
    };
  }
}

/**
 * Validate URL format
 */
function isValidUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}
