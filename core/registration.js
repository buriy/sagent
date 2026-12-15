// Only the bridge can certify that registration was lost before terminal input.
export const registrationBeforeInput = "Screen is reconnecting. No input was sent to the terminal.";

export function automaticImportSession(request) {
  if (request?.originPluginId !== "provider-screen" || !Array.isArray(request.input) || !request.input.length) return;
  const command = request.input[0].text;
  const match = /^\/import ([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/.exec(command);
  if (match && request.input.every(block => block.type === "text" && block.visibility === "agent-only" &&
      !block.mentions?.length && block.text === command)) return match[1];
}

// A fresh send can append another /import to the rejected input on each scan.
export async function blockedImport(threads, thread, screen, signal) {
  if (thread.status !== "error") return false;
  const [last, previous] = await threads.events.list({threadId:thread.id, signal,
    types:["client/turn/requested", "client/turn/rejected", "turn/input/accepted"], order:"desc", limit:"2"});
  if (last?.type !== "client/turn/rejected" || previous?.type !== "client/turn/requested") return false;
  const request = previous.data;
  if (request.requestId !== last.data.requestId || request.execution?.model !== screen.id ||
      automaticImportSession(request) !== screen.session) return false;
  return last.data.message === "The scodex terminal has exited" || request.input.length > 1;
}

export async function retryRegistration(threads, failure, sendAt) {
  const {threadId, requestId} = failure;
  if (failure.inputAccepted || failure.errorInfo) return;
  const thread = await threads.get({threadId});
  if (thread.providerId !== "screen" || thread.status !== "error" || thread.archivedAt || thread.deletedAt) return;
  const [rejection] = await threads.events.list({threadId, types:["client/turn/rejected"], order:"desc", limit:"1"});
  if (rejection?.data.requestId !== requestId || rejection.data.message !== registrationBeforeInput) return;
  const [request] = await threads.events.list({threadId, types:["client/turn/requested"],
    beforeSeq:String(rejection.seq), order:"desc", limit:"1"});
  // Discovery already retries unread history on its next inventory pass.
  if (request?.data.requestId === requestId && automaticImportSession(request.data)) return;
  await threads.retry({threadId, turnRequestId:requestId, sendAt, reason:"Waiting for sagent to reconnect."});
}
