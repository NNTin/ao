import { renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useUiStore } from "../renderer/stores/ui-store";

// NNTin fork: saved hosts connect without an AO Cloud account, and the AO
// Cloud host list is read only for a signed-in account
// (renderer/hooks/useRemoteHosts.ts).

const remotes = vi.hoisted(() => ({
	list: vi.fn(),
	connect: vi.fn(),
	disconnect: vi.fn(),
	connected: vi.fn(),
	importAccountHost: vi.fn(),
	pruneAccountHosts: vi.fn(),
}));
const account = vi.hoisted(() => ({ status: "unauthenticated" as "authenticated" | "unauthenticated" | "loading", cloudUrl: "" }));
const cloud = vi.hoisted(() => ({ listAccountRemoteHosts: vi.fn(async () => []) }));

vi.mock("../renderer/lib/bridge", () => ({ aoBridge: { remotes } }));
vi.mock("../renderer/lib/cloud-session", () => ({ useCloudSession: () => ({ status: account.status, session: account.status === "authenticated" ? { user: { id: "user-a" } } : null }) }));
vi.mock("../renderer/lib/account-remote-hosts", () => cloud);
vi.mock("../renderer/hooks/useSettings", () => ({ useSettings: () => ({ settings: { cloudControlPlaneUrl: account.cloudUrl } }) }));

import { useRemoteHosts } from "../renderer/hooks/useRemoteHosts";
import { connectedHosts } from "../renderer/lib/host-clients";

beforeEach(() => {
	account.status = "unauthenticated";
	account.cloudUrl = "";
	remotes.list.mockReset().mockResolvedValue([
		{ hostId: "box-a", label: "Box A", url: "http://box-a:3001" },
		{ hostId: "box-b", label: "Box B", url: "http://box-b:3001" },
	]);
	remotes.connect.mockReset().mockImplementation(async (url: string) => ({
		hostId: url.includes("box-a") ? "box-a" : "box-b",
		label: url.includes("box-a") ? "Box A" : "Box B",
		url,
		base: "http://127.0.0.1:4000",
	}));
	remotes.disconnect.mockReset().mockResolvedValue(undefined);
	remotes.importAccountHost.mockReset();
	remotes.pruneAccountHosts.mockReset();
	cloud.listAccountRemoteHosts.mockClear();
	useUiStore.setState({ developerMode: true, remoteHosts: true });
});

afterEach(() => {
	useUiStore.setState({ developerMode: false, remoteHosts: false });
});

const allConnected = (hosts: Array<{ status: string }>) => hosts.length === 2 && hosts.every((host) => host.status === "connected");

it("connects saved hosts without an AO Cloud sign-in", async () => {
	const { result } = renderHook(() => useRemoteHosts());
	await waitFor(() => expect(allConnected(result.current.hosts)).toBe(true));
	expect(connectedHosts()).toEqual(expect.arrayContaining(["box-a", "box-b"]));
});

it("waits for the AO Cloud session to load", () => {
	account.status = "loading";
	const { result } = renderHook(() => useRemoteHosts());
	expect(result.current.hosts).toEqual([]);
	expect(remotes.list).not.toHaveBeenCalled();
});

it("does not read the AO Cloud host list when there is no AO Cloud session", async () => {
	account.cloudUrl = "https://cloud.example";
	const { result } = renderHook(() => useRemoteHosts());
	await waitFor(() => expect(allConnected(result.current.hosts)).toBe(true));
	expect(cloud.listAccountRemoteHosts).not.toHaveBeenCalled();
	expect(remotes.importAccountHost).not.toHaveBeenCalled();
	expect(remotes.pruneAccountHosts).not.toHaveBeenCalled();
});

it("keeps hosts available after the AO Cloud session ends", async () => {
	account.status = "authenticated";
	const { result, rerender } = renderHook(() => useRemoteHosts());
	await waitFor(() => expect(allConnected(result.current.hosts)).toBe(true));
	account.status = "unauthenticated";
	rerender();
	await waitFor(() => expect(allConnected(result.current.hosts)).toBe(true));
	expect(connectedHosts()).toEqual(expect.arrayContaining(["box-a", "box-b"]));
});
