import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { atomicWriteFile } from "./file-lock.js";

interface WorkspaceStage {
  directory: string;
  identity: string;
  token: string;
}

const stageName = /^\.ccr-write-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const tokenPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const stagedName = "content.tmp";

function directoryIdentity(stat: fs.BigIntStats): string {
  return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
}

function discardStage({ directory, identity, token }: WorkspaceStage): void {
  const stat = fs.lstatSync(directory, { bigint: true, throwIfNoEntry: false });
  if (!stat?.isDirectory() || directoryIdentity(stat) !== identity) return;
  if (fs.realpathSync.native(directory) !== directory) return;

  const marker = path.join(directory, `owner-${token}`);
  const owner = fs.lstatSync(marker, { throwIfNoEntry: false });
  if (owner?.isFile() && owner.nlink === 1 && owner.size === 0) {
    const staged = path.join(directory, stagedName);
    const entry = fs.lstatSync(staged, { throwIfNoEntry: false });
    if (entry?.isFile() && entry.nlink === 1) fs.unlinkSync(staged);
    fs.unlinkSync(marker);
  }
  try {
    fs.rmdirSync(directory);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTEMPTY") throw error;
  }
}

/** Both stage publication and recovery run under the session checkpoint lock. */
export function discardWorkspaceStage(journal: string): void {
  let raw: string;
  try {
    raw = fs.readFileSync(journal, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  const stage = JSON.parse(raw) as Partial<WorkspaceStage> | null;
  if (
    !stage ||
    typeof stage.directory !== "string" ||
    !path.isAbsolute(stage.directory) ||
    !stageName.test(path.basename(stage.directory)) ||
    typeof stage.identity !== "string" ||
    typeof stage.token !== "string" ||
    !tokenPattern.test(stage.token)
  ) {
    throw new Error("Invalid checkpoint write journal");
  }
  discardStage({ directory: stage.directory, identity: stage.identity, token: stage.token });
  fs.rmSync(journal, { force: true });
}

export function withWorkspaceStage(
  journal: string,
  filePath: string,
  publish: (staged: string) => void,
): void {
  discardWorkspaceStage(journal);
  const parent = fs.realpathSync.native(path.dirname(filePath));
  const directory = path.join(parent, `.ccr-write-${randomUUID()}`);
  fs.mkdirSync(directory, { mode: 0o700 });
  const identity = directoryIdentity(fs.lstatSync(directory, { bigint: true }));
  const token = randomUUID();
  const stage = { directory, identity, token };
  try {
    // An interruption before publishing this journal can leave an empty
    // directory. Content only appears after recovery can identify its owner.
    atomicWriteFile(journal, JSON.stringify(stage));
    fs.closeSync(fs.openSync(path.join(directory, `owner-${token}`), "wx", 0o600));
    publish(path.join(directory, stagedName));
  } finally {
    try {
      discardStage(stage);
      fs.rmSync(journal, { force: true });
    } catch {
      // Leave the journal available for retry without masking the write result.
    }
  }
}
