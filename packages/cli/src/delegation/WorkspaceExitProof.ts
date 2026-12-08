import type { DelegatedWorkerLane } from './DelegatedWorkerSessionStore';
import { isIdentityOnlyNativeHold } from './NativeSessionDeletion';

/** Selection retirement never grants workspace disposal authority by itself. */
export function hasExactWorkerExit(lane: DelegatedWorkerLane): boolean {
  const generation = lane.contextGeneration ?? 0;
  return Number.isSafeInteger(generation) && generation >= 0
    && lane.shutdownConfirmedGeneration === generation && lane.nativeGroupExitGeneration === generation
    && !lane.contextResetPending && !lane.nativeHistoryExitUnconfirmed && !lane.nativeMaintenanceExitUnconfirmed;
}

export function permitsWorkspaceReclamation(lane: DelegatedWorkerLane): boolean {
  return ['ready', 'dirty'].includes(lane.state) && hasExactWorkerExit(lane) && !['pending', 'waiting-exit', 'uncertain'].includes(lane.nativeDeletion?.state ?? '')
    && (!lane.nativeDeleteRequested || lane.nativeDeletion?.state === 'deleted' || isIdentityOnlyNativeHold(lane.nativeDeletion));
}

export function permitsFailedWorkspaceDisposal(lane: DelegatedWorkerLane): boolean {
  return lane.state === 'dirty' && hasExactWorkerExit(lane) && !['pending', 'waiting-exit', 'uncertain'].includes(lane.nativeDeletion?.state ?? '')
    && (!lane.nativeDeleteRequested || lane.nativeDeletion?.state === 'deleted');
}
