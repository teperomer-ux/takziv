/** Terminal helpers shared by the local scripts. */

export class NoTerminalError extends Error {}

/**
 * Reads a line from the terminal; secret input is echoed as '*'. Throws
 * NoTerminalError when there is no interactive terminal to hide input in
 * (Git Bash's mintty, a pipe, a scheduled task).
 */
export function prompt(label: string, secret: boolean): Promise<string> {
  const { stdin, stdout } = process;
  if (!stdin.isTTY) {
    return Promise.reject(new NoTerminalError("No interactive terminal for the prompt"));
  }
  stdout.write(`${label}: `);
  stdin.setRawMode(true);
  stdin.resume();
  stdin.setEncoding("utf8");

  return new Promise((resolve) => {
    let value = "";
    const onData = (chunk: string) => {
      for (const ch of chunk) {
        if (ch === "\u0003") {
          stdout.write("\n");
          process.exit(130);
        } else if (ch === "\r" || ch === "\n") {
          stdin.setRawMode(false);
          stdin.pause();
          stdin.off("data", onData);
          stdout.write("\n");
          return resolve(value);
        } else if (ch === "\u007f" || ch === "\b") {
          if (value) {
            value = value.slice(0, -1);
            stdout.write("\b \b");
          }
        } else {
          value += ch;
          stdout.write(secret ? "*" : ch);
        }
      }
    };
    stdin.on("data", onData);
  });
}
