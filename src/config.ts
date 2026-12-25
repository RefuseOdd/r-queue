import { z } from "zod";
import { snowflake } from "./access";

export const settings = z
  .object({
    queueName: z
      .string()
      .refine(
        (value) =>
          !/[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(value) &&
          Buffer.byteLength(value.trim()) <= 64,
        "Use a single line of up to 64 bytes",
      )
      .trim()
      .min(1)
      .default("R Queue"),
    startPaused: z.boolean().default(false),
    capacity: z.number().int().positive().max(10000),
    reserved: z.number().int().nonnegative().default(0),
    reservePriority: z.number().int().min(1).max(100).default(90),
    priorityTurns: z.number().int().min(1).max(10).default(2),
    intervalMs: z.number().int().min(0).max(60000).default(3000),
    reconnectSeconds: z.number().int().min(0).max(600).default(180),
    overflow: z.number().int().min(0).max(100).default(8),
    maxWaiting: z.number().int().min(1).max(2000).default(250),
    discord: z
      .object({
        guildId: snowflake,
        requireLink: z.boolean().optional(),
        requireMember: z.boolean().optional(),
        allowedRoles: z.array(snowflake).max(100).optional(),
        inviteCode: z
          .string()
          .regex(/^[a-zA-Z0-9_-]{1,64}$/)
          .optional(),
        roles: z
          .record(snowflake, z.number().int().min(1).max(100))
          .default({}),
      })
      .strict()
      .refine(
        (d) => !d.allowedRoles?.includes(d.guildId),
        "The everyone role cannot restrict entry",
      )
      .optional(),
  })
  .strict()
  .refine(
    (c) => c.reserved < c.capacity,
    "Reserve must leave an ordinary slot",
  );
export type Config = z.infer<typeof settings>;
