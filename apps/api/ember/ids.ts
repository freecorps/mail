// Ids that reach us as plain strings and go on to the email component, whose args type them (`v.id("threads")`,
// `v.file()`). Our functions take them as `v.string()` (their contract with the clients and the HTTP API), and the
// component validates them on arrival, so the brand is only asserted here, never checked. No functions here.
import type { FileId, Id } from "./_generated/dataModel";

/** A thread id of the email component (inbox args, HTTP paths). */
export const toThreadId = (id: string) => id as Id<"threads">;
/** A stored file's id (attachment args): Ember checks it exists and is ready before sending. */
export const toFileId = (id: string) => id as FileId;
