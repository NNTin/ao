import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";
import { useUiStore } from "../renderer/stores/ui-store";

// NNTin fork: Settings → Remote hosts works without an AO Cloud account, a
// blank password signs in with Authentik, and nothing about a host is sent to
// AO Cloud unless an AO Cloud session exists
// (renderer/components/settings/RemoteHostsSettings.tsx).

const saved = vi.hoisted(() => ({ entries: [] as Array<{ hostId: string; label: string; url: string }> }));
const account = vi.hoisted(() => ({ status: "unauthenticated" as "authenticated" | "unauthenticated" | "loading", cloudUrl: "" }));
const remotes = vi.hoisted(() => ({
	list: vi.fn(async () => saved.entries),
	add: vi.fn(async ({ label, url }: { label: string; url: string; password: string }) => {
		saved.entries = [{ hostId: "h_nuc", label, url }];
		return "online" as const;
	}),
	connect: vi.fn(async (url: string) => ({ hostId: "h_nuc", label: "NUC", url, base: "http://127.0.0.1:4000" })),
	disconnect: vi.fn(async () => undefined),
	remove: vi.fn(async () => { saved.entries = []; }),
	update: vi.fn(async () => "online" as const),
	issueAccountToken: vi.fn(async () => ({ token: "account-token", hostKey: "" })),
}));
const cloud = vi.hoisted(() => ({
	readAccountHostDirectory: vi.fn(async () => ({ hosts: [], fixedAddresses: false, hostKeys: false })),
	listAccountRemoteHosts: vi.fn(async () => []),
	saveAccountRemoteHost: vi.fn(async () => undefined),
	deleteAccountRemoteHost: vi.fn(async () => undefined),
}));
vi.mock("../renderer/lib/bridge", () => ({
	aoBridge: {
		remotes,
		updates: {
			onStatus: () => () => undefined,
			getStatus: async () => ({ state: "idle" }),
		},
	},
}));
vi.mock("../renderer/lib/cloud-session", () => ({ useCloudSession: () => ({ status: account.status, signIn: vi.fn() }) }));
vi.mock("../renderer/lib/account-remote-hosts", () => cloud);
vi.mock("../renderer/hooks/useSettings", () => ({ useSettings: () => ({ settings: { cloudControlPlaneUrl: account.cloudUrl } }) }));

import { RemoteHostsSettings } from "../renderer/components/settings/RemoteHostsSettings";

const renderSettings = () => render(<QueryClientProvider client={new QueryClient()}><RemoteHostsSettings /></QueryClientProvider>);

async function addHost(password = ""): Promise<void> {
	fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "NUC" } });
	fireEvent.change(screen.getByRole("textbox", { name: "Address" }), { target: { value: "https://ao.example" } });
	if (password) fireEvent.change(screen.getByLabelText("Pairing code or password"), { target: { value: password } });
	fireEvent.click(screen.getByRole("button", { name: "Add host" }));
	// The form empties once the save has finished.
	await waitFor(() => expect(screen.getByRole("textbox", { name: "Name" })).toHaveValue(""));
}

afterEach(() => {
	account.status = "unauthenticated";
	account.cloudUrl = "";
	saved.entries = [];
	useUiStore.setState({ remoteHosts: false });
	vi.clearAllMocks();
});

it("lists saved hosts and pairing controls without an AO Cloud sign-in", async () => {
	saved.entries = [{ hostId: "box-a", label: "Box A", url: "http://box-a:3001" }];
	renderSettings();
	expect(await screen.findByRole("button", { name: "Edit Box A" })).toBeVisible();
	expect(screen.getByRole("button", { name: "Add host" })).toBeVisible();
	expect(screen.queryByText("Sign in to connect remote hosts.")).toBeNull();
	expect(screen.queryByRole("button", { name: "Sign in" })).toBeNull();
});

it("adds a host without a password so it signs in with Authentik", async () => {
	renderSettings();
	const password = screen.getByLabelText("Pairing code or password");
	expect(password).not.toBeRequired();
	expect(password).toHaveAttribute("placeholder", "Leave blank to sign in with Authentik");
	await addHost();
	expect(remotes.add).toHaveBeenCalledWith({ label: "NUC", url: "https://ao.example", password: "" });
	expect(await screen.findByRole("button", { name: "Edit NUC" })).toBeVisible();
});

it("still adds a host with a typed password", async () => {
	renderSettings();
	await addHost("secret123");
	expect(remotes.add).toHaveBeenCalledWith({ label: "NUC", url: "https://ao.example", password: "secret123" });
});

it("does not hand a new host to AO Cloud when there is no AO Cloud session", async () => {
	account.cloudUrl = "https://cloud.example";
	renderSettings();
	await addHost();
	expect(remotes.add).toHaveBeenCalled();
	expect(remotes.issueAccountToken).not.toHaveBeenCalled();
	expect(cloud.readAccountHostDirectory).not.toHaveBeenCalled();
	expect(cloud.saveAccountRemoteHost).not.toHaveBeenCalled();
});

it("removes a host without asking AO Cloud when there is no AO Cloud session", async () => {
	account.cloudUrl = "https://cloud.example";
	saved.entries = [{ hostId: "box-a", label: "Box A", url: "http://box-a:3001" }];
	renderSettings();
	fireEvent.click(await screen.findByRole("button", { name: "Remove Box A" }));
	fireEvent.click(screen.getByRole("button", { name: "Remove" }));
	await waitFor(() => expect(remotes.remove).toHaveBeenCalledWith("http://box-a:3001"));
	expect(await screen.findByText("No hosts yet. Add one below.")).toBeVisible();
	expect(cloud.deleteAccountRemoteHost).not.toHaveBeenCalled();
});

it("waits for the AO Cloud session to load before listing hosts", () => {
	account.status = "loading";
	saved.entries = [{ hostId: "box-a", label: "Box A", url: "http://box-a:3001" }];
	renderSettings();
	expect(remotes.list).not.toHaveBeenCalled();
});
