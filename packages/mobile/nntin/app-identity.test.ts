import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

// NNTin fork: the Android app is a separate app from the official one. It has
// its own package id and name, its own URL scheme for the Authentik redirect,
// and it never fetches upstream's over-the-air updates (app.json).

vi.mock("expo-secure-store", () => ({ getItemAsync: vi.fn(), setItemAsync: vi.fn(), deleteItemAsync: vi.fn() }));

import { OIDC_REDIRECT_URI } from "../lib/oidc";

type ExpoConfig = {
	name: string;
	scheme: string[];
	updates: Record<string, unknown>;
	ios: { bundleIdentifier: string };
	android: { package: string; googleServicesFile?: string };
};

// Vitest runs from packages/mobile.
const root = process.cwd();
const expo = (JSON.parse(readFileSync(join(root, "app.json"), "utf8")) as { expo: ExpoConfig }).expo;

describe("app.json", () => {
	it("gives the app its own identity, so it installs next to the official app", () => {
		expect(expo.name).toBe("AO (NNTin)");
		expect(expo.android.package).toBe("xyz.nntin.ao");
		expect(expo.ios.bundleIdentifier).toBe("xyz.nntin.ao");
	});

	it("registers the URL scheme the Authentik sign-in returns to", () => {
		const scheme = new URL(OIDC_REDIRECT_URI).protocol.replace(/:$/, "");
		expect(scheme).toBe("ao-nntin");
		expect(expo.scheme).toContain(scheme);
	});

	it("turns over-the-air updates off, so an upstream update never replaces the fork's code", () => {
		expect(expo.updates).toEqual({ enabled: false });
	});

	it("keeps that identity in the config Expo resolves", () => {
		const resolve = createRequire(join(root, "package.json"))("./app.config.js") as (input: { config: ExpoConfig }) => ExpoConfig;
		const resolved = resolve({ config: expo });
		expect(resolved.name).toBe("AO (NNTin)");
		expect(resolved.android.package).toBe("xyz.nntin.ao");
		expect(resolved.scheme).toContain("ao-nntin");
		expect(resolved.updates).toEqual({ enabled: false });
	});
});
