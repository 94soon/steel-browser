import { ApiError } from "./errors.js";

export const shuttingDown = () =>
  new ApiError(
    503,
    "shutting_down",
    "The server is restarting. Send the same request again in about 10 seconds.",
  );

export const reconnecting = () =>
  new ApiError(
    503,
    "browser_reconnecting",
    "The server has just restarted and is connecting to this browser again. Send the same request again in about 10 seconds.",
  );

export const closedForChrome = () =>
  new ApiError(
    410,
    "session_ended",
    "The user closed this browser to switch to another version of Chrome. Nothing was run.",
  );

export const withPerson = () =>
  new ApiError(423, "person_in_control", "The user is using this browser now. Nothing was run.");

export const tooOld = () =>
  new ApiError(
    501,
    "not_supported",
    "This browser was opened before the server could do this. A new browser can.",
  );

export const stillWorking = () =>
  new ApiError(409, "still_working", "The AI's steps take too long. Try again soon.");
export const isPaused = () =>
  new ApiError(409, "session_paused", "This browser is paused. Resume it first.");

export const pausedByPerson = () =>
  new ApiError(423, "paused_by_person", "The user paused this browser. Nothing was run.");
