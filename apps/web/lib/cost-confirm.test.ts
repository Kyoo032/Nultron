import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  activeCostConfirm,
  editCostSignature,
  imageCostSignature,
  musicCostSignature,
  videoCostSignature,
} from "./cost-confirm";

const components = resolve(dirname(fileURLToPath(import.meta.url)), "../components");

describe("cost-confirm signatures invalidate stale confirmations", () => {
  it("invalidates video costConfirm when model, duration, resolution, aspect, audio, or reference changes", () => {
    const base = {
      model: "veo-3",
      aspect: "16:9",
      seconds: 5,
      resolution: "720p",
      audio: false,
      hasReference: false,
    };
    const quoted = { message: "Confirm $1.50", signature: videoCostSignature(base) };
    expect(activeCostConfirm(quoted, videoCostSignature(base))).toBe(quoted);
    expect(activeCostConfirm(quoted, videoCostSignature({ ...base, seconds: 10 }))).toBeNull();
    expect(activeCostConfirm(quoted, videoCostSignature({ ...base, resolution: "1080p" }))).toBeNull();
    expect(activeCostConfirm(quoted, videoCostSignature({ ...base, aspect: "9:16" }))).toBeNull();
    expect(activeCostConfirm(quoted, videoCostSignature({ ...base, audio: true }))).toBeNull();
    expect(activeCostConfirm(quoted, videoCostSignature({ ...base, model: "veo-3-pro" }))).toBeNull();
    expect(activeCostConfirm(quoted, videoCostSignature({ ...base, hasReference: true }))).toBeNull();
  });

  it("invalidates image costConfirm when model, shape, quality, tier, count, or format changes", () => {
    const base = {
      model: "gpt-image-2",
      shape: "square",
      quality: "medium",
      tier: "standard",
      count: 1,
      format: "png",
    };
    const quoted = { message: "Confirm $1.20", signature: imageCostSignature(base) };
    expect(activeCostConfirm(quoted, imageCostSignature(base))).toBe(quoted);
    expect(activeCostConfirm(quoted, imageCostSignature({ ...base, count: 4 }))).toBeNull();
    expect(activeCostConfirm(quoted, imageCostSignature({ ...base, quality: "high" }))).toBeNull();
    expect(activeCostConfirm(quoted, imageCostSignature({ ...base, tier: "2k" }))).toBeNull();
    expect(activeCostConfirm(quoted, imageCostSignature({ ...base, shape: "wide" }))).toBeNull();
    expect(activeCostConfirm(quoted, imageCostSignature({ ...base, format: "webp" }))).toBeNull();
    expect(activeCostConfirm(quoted, imageCostSignature({ ...base, model: "flux-2-pro" }))).toBeNull();
  });

  it("invalidates music costConfirm when model, mode, or instrumental changes", () => {
    const base = { model: "suno-v4", mode: "describe", instrumental: false };
    const quoted = { message: "Confirm $1.10", signature: musicCostSignature(base) };
    expect(activeCostConfirm(quoted, musicCostSignature(base))).toBe(quoted);
    expect(activeCostConfirm(quoted, musicCostSignature({ ...base, model: "suno-v5" }))).toBeNull();
    expect(activeCostConfirm(quoted, musicCostSignature({ ...base, mode: "custom" }))).toBeNull();
    expect(activeCostConfirm(quoted, musicCostSignature({ ...base, instrumental: true }))).toBeNull();
  });

  it("invalidates edit costConfirm when sub, tier, model, video controls, image controls, or reference change", () => {
    const base = {
      sub: "video" as const,
      tier: "standard",
      model: "grok-imagine-video",
      seconds: 5,
      resolution: "720p",
      audio: false,
      imageQuality: "medium",
      imageTier: "",
      imageCount: 1,
      imageFormat: "",
      hasReference: false,
    };
    const quoted = { message: "Confirm $1.80", signature: editCostSignature(base) };
    expect(activeCostConfirm(quoted, editCostSignature(base))).toBe(quoted);
    expect(activeCostConfirm(quoted, editCostSignature({ ...base, sub: "image" }))).toBeNull();
    expect(activeCostConfirm(quoted, editCostSignature({ ...base, tier: "cinematic" }))).toBeNull();
    expect(activeCostConfirm(quoted, editCostSignature({ ...base, seconds: 10 }))).toBeNull();
    expect(activeCostConfirm(quoted, editCostSignature({ ...base, resolution: "1080p" }))).toBeNull();
    expect(activeCostConfirm(quoted, editCostSignature({ ...base, audio: true }))).toBeNull();
    expect(activeCostConfirm(quoted, editCostSignature({ ...base, hasReference: true }))).toBeNull();

    const imageBase = { ...base, sub: "image" as const, model: "gpt-image-2" };
    const imageQuoted = { message: "Confirm $1.40", signature: editCostSignature(imageBase) };
    expect(activeCostConfirm(imageQuoted, editCostSignature({ ...imageBase, imageCount: 4 }))).toBeNull();
    expect(activeCostConfirm(imageQuoted, editCostSignature({ ...imageBase, imageQuality: "high" }))).toBeNull();
  });
});

describe("studio cost-confirm control wiring", () => {
  it("never wires bare setPick/setVideoPick/setImagePick/setSub without clearing costConfirm", () => {
    const videos = readFileSync(resolve(components, "videos-studio.tsx"), "utf8");
    expect(videos).not.toContain("onChange={setPick}");
    expect(videos).toContain("onChange={changePick}");
    expect(videos).toContain("activeCostConfirm(costConfirm, costSignature)");

    const images = readFileSync(resolve(components, "images-studio.tsx"), "utf8");
    expect(images).not.toContain("onChange={setPick}");
    expect(images).toContain("onChange={changePick}");
    expect(images).toContain("activeCostConfirm(costConfirm, costSignature)");

    const music = readFileSync(resolve(components, "music-studio.tsx"), "utf8");
    expect(music).toContain("activeCostConfirm(costConfirm, costSignature)");
    expect(music).toContain("setMode(event.target.value as Mode);");
    expect(music).toContain("setInstrumental(event.target.checked);");

    const edit = readFileSync(resolve(components, "edit-generate-tab.tsx"), "utf8");
    expect(edit).not.toContain("onChange={setVideoPick}");
    expect(edit).not.toContain("onChange={setImagePick}");
    expect(edit).not.toContain('onClick={() => setSub("image")}');
    expect(edit).not.toContain('onClick={() => setSub("video")}');
    expect(edit).toContain("onChange={changeVideoPick}");
    expect(edit).toContain("onChange={changeImagePick}");
    expect(edit).toContain('onClick={() => changeSub("image")}');
    expect(edit).toContain('onClick={() => changeSub("video")}');
    expect(edit).toContain("activeCostConfirm(costConfirm, costSignature)");
  });
});
