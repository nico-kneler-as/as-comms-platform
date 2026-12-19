import type { Task } from "graphile-worker";

import {
  reconcileExternalSendContacts,
  type ReconcileExternalSendContactsDependencies,
} from "../ops/reconcile-external-send-contacts.js";

export const reconcileExternalSendContactsJobName =
  "reconcile-external-send-contacts" as const;

export type ReconcileExternalSendContactsTaskDependencies =
  ReconcileExternalSendContactsDependencies;

export function createReconcileExternalSendContactsTask(
  dependencies: ReconcileExternalSendContactsTaskDependencies,
): Task {
  return async () => {
    const report = await reconcileExternalSendContacts(dependencies);
    if (report.errors.length > 0 && report.linked === 0) {
      throw new Error(
        `External send contact reconcile made no progress and produced ${report.errors.length.toString()} errors.`,
      );
    }
  };
}
