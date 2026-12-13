/**
 * Answers to a blocked agent (an approval menu, a trust dialog, a question)
 * travel as logical key presses through Herdr's `agent.send_keys`, never as a
 * pasted prompt: Herdr itself refuses `agent.prompt` while the agent is blocked.
 *
 * Only short, explicit key sequences qualify, so a prose prompt typed while the
 * agent happened to be blocked is never turned into keystrokes on a menu.
 * Herdr validates every key before writing any byte, so a name it does not
 * support comes back as `invalid_key` with nothing sent.
 */

const MAX_KEYS = 8;

const NAMED = new Set([
  "enter",
  "esc",
  "tab",
  "shift+tab",
  "space",
  "backspace",
  "up",
  "down",
  "left",
  "right",
]);

const ALIASES: Record<string, string> = { escape: "esc", return: "enter", intro: "enter" };

const SINGLE = /^[0-9a-z]$/u;
const CTRL = /^ctrl\+[a-z]$/u;

/**
 * The keys to press for `text`, or `undefined` when `text` is not a key
 * sequence. Tokens are separated by spaces or commas: `1`, `enter`,
 * `down down enter`, `esc`, `y`.
 */
export function parseAnswerKeys(text: string): string[] | undefined {
  const tokens = text
    .trim()
    .toLowerCase()
    .split(/[\s,]+/u)
    .filter((token) => token !== "");
  if (tokens.length === 0 || tokens.length > MAX_KEYS) return undefined;
  const keys: string[] = [];
  for (const raw of tokens) {
    const token = ALIASES[raw] ?? raw;
    if (!SINGLE.test(token) && !NAMED.has(token) && !CTRL.test(token)) return undefined;
    keys.push(token);
  }
  return keys;
}
