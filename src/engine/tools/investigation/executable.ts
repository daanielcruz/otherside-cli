import { delimiter, isAbsolute } from "node:path";

// Relative PATH entries resolve against the working directory, which is the investigated content.
export function trustedExecutable(name: string): string | null {
  const path = (process.env.PATH ?? "").split(delimiter).filter(isAbsolute).join(delimiter);
  return Bun.which(name, { PATH: path });
}
