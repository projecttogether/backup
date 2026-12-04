import { describe, expect, it } from "vitest";
import { driveItem, remotesOf } from "./google-drive";

const key = JSON.stringify(
  { type: "service_account", client_email: "a@b.iam.gserviceaccount.com", private_key: "x" },
  null,
  2,
);

describe("Google Drive", () => {
  it("builds one rclone remote for a shared drive, read-only, as the Workspace user", () => {
    const [remote] = remotesOf(
      { config: { subject: "backup@example.org", scope: { type: "shared_drive", driveId: "0ABCdefGHIjk" } } },
      key,
    );
    expect(remote!.target).toBe("");
    expect(remote!.env).toMatchObject({
      RCLONE_CONFIG_GDRIVE_TYPE: "drive",
      RCLONE_CONFIG_GDRIVE_SCOPE: "drive.readonly",
      RCLONE_CONFIG_GDRIVE_IMPERSONATE: "backup@example.org",
      RCLONE_CONFIG_GDRIVE_TEAM_DRIVE: "0ABCdefGHIjk",
      RCLONE_CONFIG_GDRIVE_EXPORT_FORMATS: "docx,xlsx,pptx,svg",
    });
    // The key on one line.
    expect(remote!.env.RCLONE_CONFIG_GDRIVE_SERVICE_ACCOUNT_CREDENTIALS).not.toContain("\n");
  });

  it("gives each folder its own, unique folder in the copy", () => {
    const remotes = remotesOf(
      {
        config: {
          subject: "backup@example.org",
          scope: {
            type: "folders",
            folders: [
              { id: "1aaaaaaaaaaa", label: "Finance/2026" },
              { id: "1bbbbbbbbbbb", label: "finance 2026" },
              { id: "1ccccccccccc", label: "Board" },
            ],
          },
        },
      },
      key,
    );
    expect(remotes.map((remote) => remote.target)).toEqual(["Finance 2026", "finance 2026 2", "Board"]);
    expect(remotes[2]!.env.RCLONE_CONFIG_GDRIVE_ROOT_FOLDER_ID).toBe("1ccccccccccc");
  });

  it("lists each file under its folder in the copy, with a version from its size and time", () => {
    const item = driveItem("Board", {
      path: "2026/minutes.docx",
      size: -1,
      modTime: "2026-11-02T10:00:00.123Z",
    });
    expect(item).toEqual({
      path: "Board/2026/minutes.docx",
      version: "-1|2026-11-02T10:00:00.123Z",
      size: null,
      modTime: new Date("2026-11-02T10:00:00.123Z"),
    });
    expect(driveItem("", { path: "a.pdf", size: 3, modTime: "2026-11-02T10:00:00Z" })).toMatchObject({
      path: "a.pdf",
      size: 3,
    });
  });
});
