import { z } from "zod";
import { defineConnectorTool } from "../types.js";
import { googlePreset, pageToken, resourceId } from "./preset.js";

const pagination = { maxResults: z.number().int().min(1).max(50).optional(), pageToken };
function pageQuery(input: { maxResults?: number; pageToken?: string }) {
  return { maxResults: String(input.maxResults ?? 10), pageToken: input.pageToken };
}

const service = {
  host: "youtube.googleapis.com",
  reference: "/youtube/v3/docs",
  badge: "YT",
  color: "#ff0000",
} as const;

export const youtube = googlePreset(service, {
  id: "youtube",
  title: "YouTube",
  description: "List your playlists, read playlist items, and search for videos.",
  scope: "youtube.readonly",
  access: "read",
  tools: [
    defineConnectorTool({
      name: "list_playlists",
      description: "List playlists owned by the signed-in YouTube user.",
      schema: z.object(pagination).strict(),
      idempotent: true,
      run: (api, input) => api.request("GET", "/youtube/v3/playlists", {
        query: { part: "snippet,contentDetails", mine: "true", ...pageQuery(input) },
      }),
    }),
    defineConnectorTool({
      name: "list_playlist_items",
      description: "List items in a playlist accessible to the signed-in YouTube user.",
      schema: z.object({ playlistId: resourceId, ...pagination }).strict(),
      idempotent: true,
      run: (api, input) => api.request("GET", "/youtube/v3/playlistItems", {
        query: { part: "snippet,contentDetails", playlistId: input.playlistId, ...pageQuery(input) },
      }),
    }),
    defineConnectorTool({
      name: "search_videos",
      description: "Search YouTube videos by query.",
      schema: z.object({ query: z.string().min(1).max(256), ...pagination }).strict(),
      idempotent: true,
      run: (api, input) => api.request("GET", "/youtube/v3/search", {
        query: { part: "snippet", type: "video", q: input.query, ...pageQuery(input) },
      }),
    }),
  ],
});
