import { describe, expect, it } from "vitest";
import { sizeText, skipOf, skipRules } from "./skip";

describe("files to skip", () => {
  it("skips videos and other file types by their ending, without regard to case", () => {
    const rules = skipRules({ videos: true, fileTypes: ["psd", "tar.gz"] })!;
    expect(rules.file("Team/party.MOV", 5)).toBe(true);
    expect(rules.file("clip.mp4", null)).toBe(true);
    expect(rules.file("design.PSD", 5)).toBe(true);
    expect(rules.file("old/site.tar.gz", 5)).toBe(true);
    expect(rules.file("movie.txt", 5)).toBe(false);
    expect(rules.file("mov", 5)).toBe(false);
    expect(rules.file("other.gz", 5)).toBe(false);
    expect(rules.file("Videos/notes.txt", 5)).toBe(false);
  });

  it("skips every folder of a name, wherever it is; a path narrows it down", () => {
    const rules = skipRules({ folders: ["Raw footage", "Marketing/Archive"] })!;
    expect(rules.file("Team/raw FOOTAGE/take.txt", 1)).toBe(true);
    expect(rules.file("Raw footage/a/b.txt", 1)).toBe(true);
    expect(rules.file("Raw footage 2/take.txt", 1)).toBe(false);
    expect(rules.file("Team/Raw footage", 1)).toBe(false);
    expect(rules.file("Drive/Marketing/Archive/2020.pdf", 1)).toBe(true);
    expect(rules.file("Sales/Archive/2020.pdf", 1)).toBe(false);
    expect(rules.file("Marketing/x/Archive/2020.pdf", 1)).toBe(false);
    expect(rules.folder("Team/Raw footage")).toBe(true);
    expect(rules.folder("Team/Raw footage/b")).toBe(true);
    expect(rules.folder("Marketing")).toBe(false);
  });

  it("skips files larger than the limit; a file of unknown size stays", () => {
    const rules = skipRules({ largerThan: 100 })!;
    expect(rules.file("a.bin", 101)).toBe(true);
    expect(rules.file("a.bin", 100)).toBe(false);
    expect(rules.file("a.docx", null)).toBe(false);
  });

  it("applies only to the paths it is given", () => {
    const rules = skipRules({ videos: true, fileTypes: ["json"] }, (path) => path.includes("/files/"))!;
    expect(rules.file("pages/1/files/b-clip.mp4", null)).toBe(true);
    expect(rules.file("pages/1/page.json", 10)).toBe(false);
  });

  it("skips nothing without settings, also for a source saved before they existed", () => {
    expect(skipRules({})).toBeNull();
    expect(skipRules(skipOf({ subject: "backup@example.org" }))).toBeNull();
    expect(skipRules(skipOf({ skip: { videos: "yes" } }))).toBeNull();
    expect(skipOf({ skip: { videos: true } })).toEqual({
      videos: true,
      fileTypes: [],
      folders: [],
      largerThan: null,
    });
  });

  it("writes sizes as the web app does", () => {
    expect(sizeText(24)).toBe("24 B");
    expect(sizeText(2048)).toBe("2 KB");
    expect(sizeText(1.5 * 1024 ** 3)).toBe("1.5 GB");
  });
});
