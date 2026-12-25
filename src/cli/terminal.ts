import { createInterface } from "node:readline/promises";

/** Ends the command with a message and no stack trace. */
export class Stop extends Error {}

export async function confirm(question: string): Promise<boolean> {
  if (!process.stdin.isTTY) throw new Stop("Nobody can answer here. Add --yes to go ahead without asking.");
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return /^y(es)?$/i.test((await rl.question(`${question} [y/N] `)).trim());
  } finally {
    rl.close();
  }
}
