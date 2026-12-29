import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { fileURLToPath } from "node:url";
import type { EntryId } from "@earendil-works/pi-durable";
import {
	AssistantEntry,
	BACKGROUND_CONTEXT as context,
	type EpochMs,
	idOf,
	sessionOf,
	type SessionId,
	ThingsList,
	until,
	uuidv7,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import type { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import type { ModelId } from "@earendil-works/pi-roam/v1/providers";
import { makeWorkspace, Things } from "@earendil-works/pi-roam/v1/server";
import { AgentConversation, AgentKind, ChatEntry, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import {
	BROWSER_SKIP,
	DESKTOP,
	openPage,
	owner,
	PHONE,
	person,
	TEST_MODEL_PROVIDER,
	testModelProvider,
	within,
} from "@earendil-works/pi-roam/v1/testing";
import type { ConversationView } from "@earendil-works/pi-roam/v1/worker";
import { SessionSearch } from "./plugins/search/contract.ts";
import { SearchDatabase } from "./plugins/search/database.ts";

const main = "1" as ConversationKey;
const alternate = "2" as ConversationKey;
const builtIn = fileURLToPath(new URL("./plugins/", import.meta.url));

it("filters by session and conversation before applying the hit limit", () => {
	const dir = mkdtempSync(join(tmpdir(), "roam-scoped-index-"));
	const index = new SearchDatabase(join(dir, "search.sqlite"), "startup");
	try {
		const a = uuidv7() as SessionId;
		const b = uuidv7() as SessionId;
		const add = (session: SessionId, conversation: ConversationKey, messageAt: number, text: string) => {
			const bookmark = index.bookmark(session, conversation);
			assert.ok(bookmark);
			index.index({
				session,
				conversation,
				generation: bookmark.generation,
				after: 0,
				through: messageAt as EntryId,
				messages: [{ entry: messageAt as EntryId, role: "user", messageAt: messageAt as EpochMs, text }],
			});
		};
		add(a, main, 1, "periwinkle alpha");
		add(a, alternate, 2, "periwinkle beta");
		add(b, main, 3, "periwinkle gamma");
		const query = "periwinkle";
		assert.equal(index.visibleMatches({ query, sessions: [a, b], limit: 1 })[0]?.session, b);
		assert.equal(index.visibleMatches({ query, sessions: [a], limit: 1 })[0]?.conversation, alternate);
		const scoped = index.visibleMatches({ query, sessions: [a], conversation: main, limit: 1 });
		assert.deepEqual(
			scoped.map(({ session, conversation, snippet }) => [session, conversation, snippet]),
			[[a, main, "periwinkle alpha"]],
		);
		assert.deepEqual(index.visibleMatches({ query, sessions: [b], conversation: alternate, limit: 1 }), []);
	} finally {
		index.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("finds and opens an exact message without leaking results across sessions", { skip: BROWSER_SKIP }, async () => {
	const page = await openPage({ builtIn, plugins: [TEST_MODEL_PROVIDER], as: owner, viewport: DESKTOP }, context);
	try {
		const { server, as, browser } = page;
		const by = { kind: "person", person: as.person } as const;
		const pi = await server.host.root(async (ctx) => (await ctx.get(Things, {})).pi({}, ctx), context);
		const provider = await testModelProvider(server, { workspace: pi, by: as, script: ["Noted."] }, context);
		const model = { provider, model: "faux-1" as ModelId, thinking: "off" } as const;
		const makeSession = (name: string) =>
			server.host.root(async (ctx) => {
				const { workspace } = await makeWorkspace(
					await ctx.get(Things, {}),
					SessionWorkspace,
					{ workspace: pi, name, input: { model }, by },
					ctx,
				);
				const session = sessionOf(workspace);
				const things = await ctx.get(ThingsList, { workspace, kind: AgentKind.name, from: "" });
				const { rows } = await until(things.list, (list) => list.rows.length > 0, within("its agent thing", ctx));
				const thing = idOf(AgentKind, rows[0]!);
				assert.ok(thing);
				const agent = await ctx.get(AgentKind.contract, { workspace, thing });
				const conversation = await until(agent.main, (key) => key !== null, within("main conversation", ctx));
				assert.ok(conversation);
				return { session, conversation };
			}, context);
		const alpha = await makeSession("Alpha session");
		const beta = await makeSession("Beta session");
		const send = (where: typeof alpha, text: string) =>
			server.host.root(
				async (ctx) => {
					const feed = withTicks(await ctx.get(AgentConversation, where), "send");
					assert.ok(feed?.view);
					const watch = await feed.view.watch(ctx);
					try {
						await feed.submit({ parts: [text], whenBusy: "followUp", requestId: uuidv7() }, ctx);
						await until(
							feed.view,
							(now) => (now as ConversationView | null)?.entries.some(AssistantEntry.is) === true,
							within("assistant answer", ctx),
						);
					} finally {
						await watch.stop();
					}
				},
				context,
				{ principal: as },
			);
		const query = "periwinkle";
		await send(alpha, "Periwinkle alpha breadcrumb");
		await send(beta, "Periwinkle beta breadcrumb");

		const search = (principal: typeof as, scope?: typeof alpha) =>
			server.host.root(
				async (ctx) => {
					const found = await ctx.get(SessionSearch, {});
					try {
						return await found.search({ query, limit: 10, within: scope }, ctx);
					} finally {
						found.release();
					}
				},
				context,
				{ principal },
			);
		const global = await eventually(
			() => search(as),
			(hits) => hits.length === 2,
		);
		assert.deepEqual(new Set(global.map((hit) => hit.session)), new Set([alpha.session, beta.session]));
		const alphaHit = global.find((hit) => hit.session === alpha.session);
		assert.ok(alphaHit);
		assert.deepEqual(await search(as, alpha), [alphaHit]);
		const stranger = await person(server, { name: "Unshared reader" }, context);
		assert.deepEqual(await search(stranger, alpha), []);

		// Move the target out of the transcript's initial 30 rendered rows without invoking a model.
		await server.host.root(
			async (ctx) => {
				const feed = withTicks(await ctx.get(AgentConversation, alpha), "send");
				assert.ok(feed?.view);
				const watch = await feed.view.watch(ctx);
				try {
					for (let i = 1; i <= 36; i++) {
						await feed.submit(
							{ parts: [`Filler note ${i}`], to: "people", whenBusy: "followUp", requestId: uuidv7() },
							ctx,
						);
					}
					await until(
						feed.view,
						(now) =>
							(now as ConversationView | null)?.entries.some(
								(entry) => ChatEntry.is(entry) && entry.data.said === "Filler note 36",
							) === true,
						within("last filler note", ctx),
					);
				} finally {
					await watch.stop();
				}
			},
			context,
			{ principal: as },
		);
		await page.open(`/w/${pi}/${alpha.session}`);
		const trigger = "[data-pane-tabs] [data-find-in-conversation]";
		const input = "[data-command-menu] input";
		const hit = "[data-search-hit]";
		await browser.wait(`document.querySelector("[data-transcript]")?.innerText.includes("Filler note 36")`);
		assert.doesNotMatch(await browser.text("[data-transcript]"), /alpha breadcrumb/);
		assert.equal(
			await browser.evaluate('document.querySelector("[data-transcript] [data-find-in-conversation]")'),
			null,
		);
		assert.equal(
			await browser.evaluate(`document.querySelector(${JSON.stringify(trigger)})?.getAttribute("aria-label")`),
			"Find in conversation",
		);
		await browser.click(trigger);
		await browser.wait(`document.activeElement?.matches(${JSON.stringify(input)})`);
		assert.match(await browser.text("[data-command-menu]"), /Search messages in this conversation/);
		await browser.type(input, query);
		await browser.wait(`document.querySelector(${JSON.stringify(hit)})?.innerText.includes("alpha breadcrumb")`);
		assert.equal(await browser.evaluate(`document.querySelectorAll(${JSON.stringify(hit)}).length`), 1);
		await browser.click(hit);
		await browser.wait(
			`document.querySelector('[data-reveal-entry="${alphaHit.entry}"]')?.innerText.includes("alpha breadcrumb")`,
		);
		assert.equal(await browser.evaluate(`!!document.querySelector("[data-command-menu]")`), false);

		await browser.size(PHONE);
		const phoneTrigger = "[data-coding-strip] [data-find-in-conversation]";
		await browser.click(phoneTrigger);
		await browser.wait(`document.activeElement?.matches(${JSON.stringify(input)})`);
		await browser.type(input, query);
		await browser.wait(`document.querySelector(${JSON.stringify(hit)})?.innerText.includes("alpha breadcrumb")`);
		assert.equal(await browser.evaluate(`document.querySelectorAll(${JSON.stringify(hit)}).length`), 1);
		await browser.escape();
		assert.deepEqual(browser.errors, []);
		assert.deepEqual(server.errors, []);
	} finally {
		await page.close(context);
	}
});

async function eventually<T>(run: () => Promise<T>, accept: (value: T) => boolean): Promise<T> {
	for (let i = 0; i < 100; i++) {
		const result = await run();
		if (accept(result)) return result;
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
	throw new Error("Search index did not catch up");
}
