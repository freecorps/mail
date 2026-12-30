// Where a reply or a forward was written from. Its mutation only names the conversation: if that one is deleted and the
// app closed before the server refuses it, nothing else says which mailbox and contact it was for. Kept on the device
// (AsyncStorage, one key per send, by `requestId`) while the send has no answer.
import AsyncStorage from "@react-native-async-storage/async-storage";

const KEY = "ember-mail:sent-from:";

export interface SentFrom {
  mailbox: string;
  contact: string;
  subject: string;
  /** A forward of a message with files: they go along by themselves, and are lost with its conversation. */
  files?: boolean;
}

/** Runs the send at once (its place in the queue is the caller's), with `from` kept until it is answered. */
export async function keepingFrom<T>(requestId: string, from: SentFrom, send: () => Promise<T>): Promise<T> {
  const kept = AsyncStorage.setItem(KEY + requestId, JSON.stringify(from)).catch(() => {});
  try {
    return await send();
  } finally {
    void kept.then(() => AsyncStorage.removeItem(KEY + requestId)).catch(() => {});
  }
}

export async function takeSentFrom(requestId: unknown): Promise<SentFrom | null> {
  if (typeof requestId !== "string") return null;
  try {
    const raw = await AsyncStorage.getItem(KEY + requestId);
    await AsyncStorage.removeItem(KEY + requestId);
    return raw ? (JSON.parse(raw) as SentFrom) : null;
  } catch {
    return null;
  }
}

export async function clearSentFrom(): Promise<void> {
  const keys = (await AsyncStorage.getAllKeys()).filter((k) => k.startsWith(KEY));
  for (const k of keys) await AsyncStorage.removeItem(k);
}
