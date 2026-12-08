// Isolated test child. Arguments are exclusively synthetic fixture paths.
const fs = require('fs/promises');
const os = require('os');
const path = require('path');
const { syncBuiltinESMExports } = require('module');
const [home, storage, point] = process.argv.slice(2);
os.homedir = () => home;
os.tmpdir = () => path.join(home, 'tmp');
syncBuiltinESMExports();
const { DelegatedWorkspaceManager } = require('../../src/delegation/DelegatedWorkspaceManager.ts');
const { DelegationOwnership } = require('../../src/delegation/DelegationOwnership.ts');
(async () => {
  await fs.mkdir(os.tmpdir(), { recursive: true });
  const owner = new DelegationOwnership(path.join(home, '.crash-owner'));
  await owner.acquire();
  const manager = new DelegatedWorkspaceManager(storage, true);
  manager.setOwnership(owner, async () => undefined);
  const link = fs.link.bind(fs);
  fs.link = async (source, target) => {
    await link(source, target);
    const name = path.basename(String(target));
    const hit = point === 'blob' ? /^[a-f0-9]{64}$/.test(name)
      : point === 'gc' ? path.basename(path.dirname(String(target))) === 'failed-integration-gc'
      : name === point;
    if (hit) process.kill(process.pid, 'SIGKILL');
  };
  await manager.maintainIntegrationScratch(() => true);
  await owner.release();
  process.exitCode = 3; // The requested publication boundary must actually execute.
})().catch(() => { process.exitCode = 2; });
