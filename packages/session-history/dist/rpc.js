import { Rpc } from "@opencode/plugin/rpc";

// The server part cannot touch a terminal client's screen, so it asks: it emits
// `open`, and the TUI part of whichever client is showing the calling session
// navigates and answers with `ack`. No ack means no client was showing it.
export const SessionHistory = Rpc.define({
  id: "session-history",
  methods: {
    ack: {
      input: {
        type: "object",
        properties: {
          requestID: {
            type: "string"
          }
        },
        required: ["requestID"],
        additionalProperties: false
      },
      output: {
        type: "object",
        additionalProperties: false
      }
    }
  },
  events: {
    open: {
      schema: {
        type: "object",
        properties: {
          requestID: {
            type: "string"
          },
          /** Session to show. */
          sessionID: {
            type: "string"
          },
          /** Root of the session that asked; only a client showing it should react. */
          from: {
            type: "string"
          }
        },
        required: ["requestID", "sessionID", "from"],
        additionalProperties: false
      }
    }
  }
});
