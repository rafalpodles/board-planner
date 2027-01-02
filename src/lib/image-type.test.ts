import { describe, expect, it } from "vitest";
import { pictureTypeOf } from "./image-type";

const bytes = (start: string) => Buffer.concat([Buffer.from(start, "latin1"), Buffer.alloc(40, 1)]);

describe("what a picture is, by its bytes", () => {
  it.each([
    ["\x89PNG\r\n\x1a\n", "image/png"],
    ["\xff\xd8\xff\xe0", "image/jpeg"],
    ["GIF87a", "image/gif"],
    ["GIF89a", "image/gif"],
    ["RIFF\x24\x00\x00\x00WEBPVP8 ", "image/webp"],
  ])("knows %j", (start, type) => {
    expect(pictureTypeOf(bytes(start))).toBe(type);
  });

  it.each([
    ["SVG", '<svg xmlns="http://www.w3.org/2000/svg">'],
    ["SVG with a declaration", '<?xml version="1.0"?><svg>'],
    ["HTML", "<!DOCTYPE html>"],
    ["PDF", "%PDF-1.7"],
    ["another RIFF file", "RIFF\x24\x00\x00\x00WAVEfmt "],
    ["a signature that is not at the start", " \x89PNG\r\n\x1a\n"],
    ["half a PNG signature", "\x89PNG"],
  ])("does not take %s for one", (_, start) => {
    expect(pictureTypeOf(bytes(start))).toBeNull();
  });

  it("takes nothing for one in no bytes at all", () => {
    expect(pictureTypeOf(new Uint8Array())).toBeNull();
  });
});
