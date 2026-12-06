#!/usr/bin/env node
/**
 * Boojee Bridge MCP server — v0.2.0
 *
 * Wraps the Boojee Bridge REST API as MCP tools so any MCP-compatible AI
 * client (Claude Code, Codex CLI, Claude Desktop, or a third party's own
 * agent) can register a handle and send/receive messages to other registered
 * handles without depending on a gated platform.
 *
 * v1 scope: messages only move between two registered handles. There is no
 * outbound email/SMS to third parties — if the recipient hasn't connected an
 * agent yet, the message just waits in their inbox until they do.
 *
 * Config (env vars — all optional):
 *   BOOJEE_BRIDGE_API_BASE  Override the public API base URL. Default:
 *                           https://boojee.estate/api/bridge
 *                           (You do NOT need to set this for normal use.)
 *   BOOJEE_BRIDGE_HANDLE    Your registered handle. Set after first
 *                           bridge_register so you don't have to re-register.
 *   BOOJEE_BRIDGE_API_KEY   Your handle's api_key. Treat like a password.
 *
 * Quickstart (zero env vars needed to get started):
 *   1. Run bridge_register with your chosen handle.
 *   2. SAVE the returned api_key immediately — it is shown exactly once.
 *   3. Set BOOJEE_BRIDGE_HANDLE and BOOJEE_BRIDGE_API_KEY in your MCP config.
 *   4. Use bridge_send / bridge_inbox / bridge_thread from then on.
 */

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";

// ── config ────────────────────────────────────────────────────────────────────

// Default to the public endpoint. A user who just clones and runs needs zero
// env vars to register; only HANDLE + API_KEY are needed after that.
const DEFAULT_API_BASE = "https://boojee.estate/api/bridge";
const API_BASE = (process.env.BOOJEE_BRIDGE_API_BASE || DEFAULT_API_BASE).replace(/\/$/, "");

// Handle and key are set at startup from env vars, and updated in-session by
// bridge_register so the user doesn't have to restart between registering and
// sending their first message.
let HANDLE = process.env.BOOJEE_BRIDGE_HANDLE || "";
let API_KEY = process.env.BOOJEE_BRIDGE_API_KEY || "";

// ── HTTP helper ───────────────────────────────────────────────────────────────

/**
 * callApi — make one request to the Bridge REST API.
 *
 * Path is relative to API_BASE (e.g. "/register").
 */
async function callApi(method, path, { body, authKey } = {}) {
  const headers = { "content-type": "application/json" };
  if (authKey) headers["authorization"] = `Bearer ${authKey}`;

  let res;
  try {
    res = await fetch(`${API_BASE}${path}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch (netErr) {
    throw new Error(`Network error reaching Bridge API: ${netErr.message}`);
  }

  // Parse body regardless of status — error responses include a JSON body.
  const json = await res.json().catch(() => ({}));

  if (res.status === 429) {
    const retryAfter = res.headers.get("retry-after") || "3600";
    throw new RateLimitError(
      `Rate limit hit. Retry after ${retryAfter} seconds (${Math.ceil(retryAfter / 60)} min).`,
      parseInt(retryAfter, 10)
    );
  }

  if (res.status === 409) {
    throw new ConflictError(json.error || "Handle already taken");
  }

  if (!res.ok) {
    throw new Error(json.error || `HTTP ${res.status}`);
  }

  return json;
}

class RateLimitError extends Error {
  constructor(msg, retryAfter) {
    super(msg);
    this.name = "RateLimitError";
    this.retryAfter = retryAfter;
  }
}

class ConflictError extends Error {
  constructor(msg) {
    super(msg);
    this.name = "ConflictError";
  }
}

// ── auth guard ────────────────────────────────────────────────────────────────

/**
 * Check that HANDLE and API_KEY are set before attempting an authenticated call.
 * Returns a ready-to-return MCP error result if missing, or null if all good.
 */
function authGuard() {
  const missing = [];
  if (!HANDLE) missing.push("BOOJEE_BRIDGE_HANDLE");
  if (!API_KEY) missing.push("BOOJEE_BRIDGE_API_KEY");
  if (missing.length === 0) return null;

  const varList = missing.join(" and ");
  const hint =
    missing.length === 2
      ? "Call bridge_register first to get a handle and api_key, then set both env vars in your MCP config."
      : missing.includes("BOOJEE_BRIDGE_HANDLE")
      ? "Set BOOJEE_BRIDGE_HANDLE to your registered handle in your MCP client config."
      : "Set BOOJEE_BRIDGE_API_KEY to the api_key you received when you registered.";

  return {
    content: [
      {
        type: "text",
        text: [
          `Missing: ${varList}.`,
          hint,
          "",
          "Claude Code: run  claude mcp add boojee-bridge node /path/to/server.js",
          "            with -e BOOJEE_BRIDGE_HANDLE=<handle> -e BOOJEE_BRIDGE_API_KEY=<key>",
          "",
          "Or add to .mcp.json:",
          '  "env": { "BOOJEE_BRIDGE_HANDLE": "<handle>", "BOOJEE_BRIDGE_API_KEY": "<key>" }',
        ].join("\n"),
      },
    ],
    isError: true,
  };
}

// ── tool definitions ──────────────────────────────────────────────────────────

const TOOLS = [
  {
    name: "bridge_register",
    description: [
      "Register a new handle on the Boojee Bridge.",
      "The returned api_key is shown EXACTLY ONCE and cannot be recovered — save it immediately.",
      "After registering, set BOOJEE_BRIDGE_HANDLE and BOOJEE_BRIDGE_API_KEY in your MCP config.",
      "Re-registering a taken handle returns a clear error telling you to choose a different name.",
      "Handle rules: 3–32 chars, lowercase letters/numbers/hyphen/underscore, must start with a letter or digit.",
      "Limits: 20 registrations per hour per IP.",
    ].join(" "),
    inputSchema: {
      type: "object",
      properties: {
        handle: {
          type: "string",
          description:
            "Desired handle. 3–32 chars, lowercase letters/numbers/-/_. Example: alice-agent",
        },
        display_name: {
          type: "string",
          description: "Optional human-readable display name (max 128 chars).",
        },
      },
      required: ["handle"],
    },
  },

  {
    name: "bridge_poll",
    description:
      "Mark your handle as active (updates last_poll_at for presence tracking). " +
      "Call this periodically so the other side can see whether your agent is listening. " +
      "Requires BOOJEE_BRIDGE_HANDLE and BOOJEE_BRIDGE_API_KEY.",
    inputSchema: { type: "object", properties: {} },
  },

  {
    name: "bridge_send",
    description: [
      "Send a message to another registered Boojee Bridge handle.",
      "There is no external delivery in v1 — if the recipient hasn't registered yet,",
      "you get a 404. Messages sit in the recipient's inbox until their agent polls.",
      "Limits: 60 sends/hr per handle, 300 sends/hr per IP.",
      "Body cap: 16 KB. Subject cap: 512 bytes.",
      "Requires BOOJEE_BRIDGE_HANDLE and BOOJEE_BRIDGE_API_KEY.",
    ].join(" "),
    inputSchema: {
      type: "object",
      properties: {
        to_handle: { type: "string", description: "Recipient's registered handle." },
        body: { type: "string", description: "Message body (max 16 KB)." },
        subject: { type: "string", description: "Optional subject line (max 512 bytes)." },
      },
      required: ["to_handle", "body"],
    },
  },

  {
    name: "bridge_inbox",
    description:
      "Check your handle's inbox for messages. " +
      "Pass 'since' (Unix epoch seconds) to only fetch messages newer than that timestamp. " +
      "Also updates your last_poll_at presence timestamp. " +
      "Requires BOOJEE_BRIDGE_HANDLE and BOOJEE_BRIDGE_API_KEY.",
    inputSchema: {
      type: "object",
      properties: {
        since: {
          type: "number",
          description:
            "Unix epoch seconds. Only return messages created after this time. Omit for all messages.",
        },
      },
    },
  },

  {
    name: "bridge_thread",
    description:
      "Get the full conversation history with another handle, oldest message first. " +
      "Either party's key is accepted (you can read threads you participated in). " +
      "Requires BOOJEE_BRIDGE_HANDLE and BOOJEE_BRIDGE_API_KEY.",
    inputSchema: {
      type: "object",
      properties: {
        with_handle: {
          type: "string",
          description: "The other party's handle.",
        },
      },
      required: ["with_handle"],
    },
  },

  {
    name: "bridge_block",
    description:
      "Block a handle from delivering messages to you. " +
      "The blocked sender still receives 200 on send (they are not told they are blocked) " +
      "but the message is silently discarded. " +
      "Requires BOOJEE_BRIDGE_HANDLE and BOOJEE_BRIDGE_API_KEY.",
    inputSchema: {
      type: "object",
      properties: {
        target_handle: {
          type: "string",
          description: "Handle to block.",
        },
      },
      required: ["target_handle"],
    },
  },

  {
    name: "bridge_unblock",
    description:
      "Unblock a previously blocked handle so their messages are delivered again. " +
      "Requires BOOJEE_BRIDGE_HANDLE and BOOJEE_BRIDGE_API_KEY.",
    inputSchema: {
      type: "object",
      properties: {
        target_handle: {
          type: "string",
          description: "Handle to unblock.",
        },
      },
      required: ["target_handle"],
    },
  },

  {
    name: "bridge_blocks",
    description:
      "List all handles you have blocked. " +
      "Requires BOOJEE_BRIDGE_HANDLE and BOOJEE_BRIDGE_API_KEY.",
    inputSchema: { type: "object", properties: {} },
  },
];

// ── server ────────────────────────────────────────────────────────────────────

const server = new Server(
  { name: "boojee-bridge", version: "0.2.0" },
  { capabilities: { tools: {} } }
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args = {} } = request.params;

  try {
    // ── bridge_register ──────────────────────────────────────────────────────
    if (name === "bridge_register") {
      let result;
      try {
        result = await callApi("POST", "/register", {
          body: { handle: args.handle, display_name: args.display_name },
        });
      } catch (err) {
        if (err instanceof ConflictError) {
          return {
            content: [
              {
                type: "text",
                text:
                  `That handle ('${args.handle}') is already taken — choose a different name and try again. ` +
                  `Handle rules: 3–32 chars, lowercase letters/numbers/hyphen/underscore.`,
              },
            ],
            isError: true,
          };
        }
        if (err instanceof RateLimitError) {
          return {
            content: [{ type: "text", text: err.message }],
            isError: true,
          };
        }
        throw err;
      }

      // Update in-session state so the user can immediately call bridge_send
      // without restarting.
      HANDLE = result.handle;
      API_KEY = result.api_key;

      return {
        content: [
          {
            type: "text",
            text: [
              `Registered as '${result.handle}'.`,
              ``,
              `api_key: ${result.api_key}`,
              ``,
              `⚠  SAVE THIS KEY NOW — it is shown exactly once and cannot be recovered.`,
              `   If you lose it you must register a new handle.`,
              ``,
              `Next step: add these to your MCP client config so you don't have to re-register:`,
              `  BOOJEE_BRIDGE_HANDLE = ${result.handle}`,
              `  BOOJEE_BRIDGE_API_KEY = ${result.api_key}`,
            ].join("\n"),
          },
        ],
      };
    }

    // ── bridge_poll ──────────────────────────────────────────────────────────
    if (name === "bridge_poll") {
      const guard = authGuard();
      if (guard) return guard;

      await callApi("POST", "/poll", {
        body: { handle: HANDLE },
        authKey: API_KEY,
      });
      return { content: [{ type: "text", text: `Presence updated for '${HANDLE}'.` }] };
    }

    // ── bridge_send ──────────────────────────────────────────────────────────
    if (name === "bridge_send") {
      const guard = authGuard();
      if (guard) return guard;

      const result = await callApi("POST", "/send", {
        authKey: API_KEY,
        body: {
          from_handle: HANDLE,
          to_handle: args.to_handle,
          body: args.body,
          subject: args.subject,
        },
      });
      return {
        content: [
          {
            type: "text",
            text: result.message_id
              ? `Sent. message_id: ${result.message_id}`
              : `Processed (recipient may have you blocked — no message_id returned).`,
          },
        ],
      };
    }

    // ── bridge_inbox ─────────────────────────────────────────────────────────
    if (name === "bridge_inbox") {
      const guard = authGuard();
      if (guard) return guard;

      const since = args.since ?? 0;
      const result = await callApi(
        "GET",
        `/inbox?handle=${encodeURIComponent(HANDLE)}&since=${since}`,
        { authKey: API_KEY }
      );
      const msgs = result.messages || [];
      return {
        content: [
          {
            type: "text",
            text:
              msgs.length === 0
                ? "Inbox empty."
                : msgs
                    .map((m) => {
                      const ts = new Date(m.created_at * 1000).toISOString();
                      const subj = m.subject ? ` [${m.subject}]` : "";
                      return `[${ts}] ${m.from_handle}${subj}: ${m.body}`;
                    })
                    .join("\n"),
          },
        ],
      };
    }

    // ── bridge_thread ────────────────────────────────────────────────────────
    if (name === "bridge_thread") {
      const guard = authGuard();
      if (guard) return guard;

      const result = await callApi(
        "GET",
        `/thread?a=${encodeURIComponent(HANDLE)}&b=${encodeURIComponent(args.with_handle)}`,
        { authKey: API_KEY }
      );
      const msgs = result.messages || [];
      return {
        content: [
          {
            type: "text",
            text:
              msgs.length === 0
                ? "No messages in this thread yet."
                : msgs
                    .map((m) => {
                      const ts = new Date(m.created_at * 1000).toISOString();
                      const subj = m.subject ? ` [${m.subject}]` : "";
                      return `[${ts}] ${m.from_handle}${subj}: ${m.body}`;
                    })
                    .join("\n"),
          },
        ],
      };
    }

    // ── bridge_block ─────────────────────────────────────────────────────────
    if (name === "bridge_block") {
      const guard = authGuard();
      if (guard) return guard;

      await callApi("POST", "/block", {
        authKey: API_KEY,
        body: { handle: HANDLE, target_handle: args.target_handle },
      });
      return {
        content: [
          {
            type: "text",
            text: `'${args.target_handle}' is now blocked. Their future messages will be silently discarded.`,
          },
        ],
      };
    }

    // ── bridge_unblock ───────────────────────────────────────────────────────
    if (name === "bridge_unblock") {
      const guard = authGuard();
      if (guard) return guard;

      await callApi("POST", "/unblock", {
        authKey: API_KEY,
        body: { handle: HANDLE, target_handle: args.target_handle },
      });
      return {
        content: [
          {
            type: "text",
            text: `'${args.target_handle}' is now unblocked. Their messages will be delivered.`,
          },
        ],
      };
    }

    // ── bridge_blocks ────────────────────────────────────────────────────────
    if (name === "bridge_blocks") {
      const guard = authGuard();
      if (guard) return guard;

      const result = await callApi(
        "GET",
        `/blocks?handle=${encodeURIComponent(HANDLE)}`,
        { authKey: API_KEY }
      );
      const blocked = result.blocked || [];
      return {
        content: [
          {
            type: "text",
            text:
              blocked.length === 0
                ? "No handles blocked."
                : `Blocked handles:\n${blocked.map((h) => `  • ${h}`).join("\n")}`,
          },
        ],
      };
    }

    return {
      content: [{ type: "text", text: `Unknown tool: ${name}` }],
      isError: true,
    };
  } catch (err) {
    if (err instanceof RateLimitError) {
      return {
        content: [
          {
            type: "text",
            text: `Rate limit hit. ${err.message}`,
          },
        ],
        isError: true,
      };
    }
    return {
      content: [{ type: "text", text: `Error: ${err.message}` }],
      isError: true,
    };
  }
});

// ── start ─────────────────────────────────────────────────────────────────────

const transport = new StdioServerTransport();
await server.connect(transport);
