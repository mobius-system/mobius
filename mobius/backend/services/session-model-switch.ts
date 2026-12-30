type Activity = { sending: number; switching: boolean };
const activity = new Map<string, Activity>();

function begin(sessionId: string, switching: boolean): (() => void) | null {
  const state = activity.get(sessionId) || { sending: 0, switching: false };
  if (state.switching || (switching && state.sending > 0)) return null;
  if (switching) state.switching = true;
  else state.sending++;
  activity.set(sessionId, state);
  return () => {
    if (switching) state.switching = false;
    else state.sending--;
    if (!state.switching && !state.sending) activity.delete(sessionId);
  };
}

export const beginSessionModelSwitch = (sessionId: string) => begin(sessionId, true);
export const beginSessionDispatch = (sessionId: string) => begin(sessionId, false);
export const isSessionModelSwitchInProgress = (sessionId: string) => activity.get(sessionId)?.switching === true;
