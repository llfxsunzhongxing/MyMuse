import * as SecureStore from "expo-secure-store";
import { FeedbackQueue } from "./feedback-queue";
export function feedbackStore(scope?: string) {
  if (!scope) return;
  try {
    return new FeedbackQueue(scope, SecureStore);
  } catch {
    return undefined;
  }
}
