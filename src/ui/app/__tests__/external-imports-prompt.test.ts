import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { join } from "node:path";
import { peek, resolveGroup } from "@/kernel/channels/ask.ts";
import {
  createMemoryFixture,
  type MemoryFixture,
} from "@/kernel/storage/memory/__tests__/fixture.ts";
import { externalImportsDecision } from "@/kernel/storage/memory/external-imports.ts";
import { collectMemoryFiles } from "@/kernel/storage/memory/loader.ts";
import {
  askAboutExternalImports,
  externalImportsQuestion,
} from "@/ui/app/external-imports-prompt.ts";

let fixture: MemoryFixture;

beforeEach(() => {
  fixture = createMemoryFixture();
});

afterEach(() => {
  fixture.cleanup();
});

function loadedPaths(): string[] {
  return collectMemoryFiles(fixture.project).map((file) => file.path);
}

async function answer(label: string | null): Promise<void> {
  for (let attempt = 0; attempt < 50 && peek() === null; attempt += 1) {
    await Bun.sleep(5);
  }
  const pending = peek();
  if (pending === null) throw new Error("no question was asked");
  resolveGroup(
    pending.id,
    label === null
      ? { declined: true, reason: "cancel" }
      : { declined: false, answers: [{ question: "", answer: label }] },
  );
}

describe("imports from outside the working directory", () => {
  it("stay unloaded until the project allows them, and the answer is kept", async () => {
    const main = fixture.write("workspace/OTHERSIDE.md", "See @../shared.md");
    const shared = fixture.write("shared.md", "shared body");
    expect(loadedPaths()).toEqual([main]);

    const asking = askAboutExternalImports(fixture.project);
    await answer("Yes, allow external imports");
    await asking;

    expect(externalImportsDecision(fixture.project)).toBe("allowed");
    expect(loadedPaths()).toEqual([main, shared]);
    await askAboutExternalImports(fixture.project);
    expect(peek()).toBeNull();
  });

  it("are refused when the question is closed", async () => {
    const main = fixture.write("workspace/OTHERSIDE.md", "See @../shared.md");
    fixture.write("shared.md", "shared body");
    const asking = askAboutExternalImports(fixture.project);
    await answer(null);
    await asking;
    expect(externalImportsDecision(fixture.project)).toBe("refused");
    expect(loadedPaths()).toEqual([main]);
  });

  it("are never asked about when only the user's own file imports from outside", async () => {
    fixture.write("config/OTHERSIDE.md", "See @../shared.md");
    fixture.write("shared.md", "shared body");
    await askAboutExternalImports(fixture.project);
    expect(peek()).toBeNull();
    expect(externalImportsDecision(fixture.project)).toBeUndefined();
  });

  it("list at most six paths once there are more than eight", () => {
    const paths = Array.from({ length: 9 }, (_, index) => join("/outside", `${index}.md`));
    const question = externalImportsQuestion(paths);
    expect(question).toContain(join("/outside", "5.md"));
    expect(question).not.toContain(join("/outside", "6.md"));
    expect(question).toContain("… +3 imports not shown.");
  });
});
