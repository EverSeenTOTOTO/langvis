import { MigrationInterface, QueryRunner } from 'typeorm';

// 可观测性基线（docs/specs/observability/tech.md §4）：六张记录表随会话级联删除；
// jobs 携带创建它的请求的追踪标识、删掉从未写入的 tokens；conversations 记会话来源。
export class Observability1788134400013 implements MigrationInterface {
  name = 'Observability1788134400013';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`CREATE TABLE "run_records" (
      "id" varchar(16) PRIMARY KEY NOT NULL,
      "conversationId" varchar(16) NOT NULL,
      "rootJobId" varchar(16), "jobId" varchar(16), "parentRunId" varchar(16),
      "traceId" varchar(64), "userId" uuid NOT NULL,
      "source" varchar(16) NOT NULL, "preset" varchar(64) NOT NULL, "workdirType" varchar(16) NOT NULL,
      "modelId" varchar(128) NOT NULL, "serviceVersion" varchar(64) NOT NULL,
      "params" jsonb NOT NULL, "budget" jsonb NOT NULL,
      "status" varchar(16) NOT NULL DEFAULT 'running',
      "endErrorCode" varchar(32), "cancelSource" varchar(16), "guardGate" varchar(16),
      "submittedAt" timestamp, "startedAt" timestamp NOT NULL, "firstChunkAt" timestamp, "endedAt" timestamp,
      "queueWaitMs" integer, "loadMs" integer, "durationMs" integer,
      "steps" integer NOT NULL DEFAULT 0, "toolCalls" integer NOT NULL DEFAULT 0,
      "parseFailures" integer NOT NULL DEFAULT 0, "emptyResponses" integer NOT NULL DEFAULT 0,
      "promptTokens" integer NOT NULL DEFAULT 0, "completionTokens" integer NOT NULL DEFAULT 0, "cachedTokens" integer,
      "estPromptTokens" integer NOT NULL DEFAULT 0, "estCompletionTokens" integer NOT NULL DEFAULT 0,
      "usageSource" varchar(16) NOT NULL DEFAULT 'none',
      "incomplete" boolean NOT NULL DEFAULT false,
      "createdAt" timestamp NOT NULL, "updatedAt" timestamp NOT NULL,
      CONSTRAINT "FK_run_records_conversation" FOREIGN KEY ("conversationId")
        REFERENCES "conversations"("id") ON DELETE CASCADE ON UPDATE NO ACTION,
      CONSTRAINT "FK_run_records_parent" FOREIGN KEY ("parentRunId")
        REFERENCES "run_records"("id") ON DELETE CASCADE ON UPDATE NO ACTION
    )`);
    await queryRunner.query(
      `CREATE INDEX "idx_run_records_conversation" ON "run_records" ("conversationId", "createdAt")`,
    );
    await queryRunner.query(
      `CREATE INDEX "idx_run_records_root_job" ON "run_records" ("rootJobId")`,
    );
    await queryRunner.query(
      `CREATE INDEX "idx_run_records_ended" ON "run_records" ("endedAt") WHERE "status" <> 'running'`,
    );
    await queryRunner.query(
      `CREATE INDEX "idx_run_records_created" ON "run_records" ("createdAt")`,
    );
    await queryRunner.query(
      `CREATE INDEX "idx_run_records_trace" ON "run_records" ("traceId")`,
    );
    await queryRunner.query(
      `CREATE INDEX "idx_run_records_model" ON "run_records" ("modelId", "createdAt")`,
    );
    await queryRunner.query(
      `CREATE INDEX "idx_run_records_version" ON "run_records" ("serviceVersion", "createdAt")`,
    );

    await queryRunner.query(`CREATE TABLE "run_steps" (
      "id" varchar(16) PRIMARY KEY NOT NULL,
      "runId" varchar(16) NOT NULL, "seq" integer NOT NULL, "startedAt" timestamp NOT NULL,
      "totalMs" integer NOT NULL, "projectMs" integer NOT NULL, "chatTtftMs" integer NOT NULL,
      "chatStreamMs" integer NOT NULL, "parseMs" integer NOT NULL, "guardMs" integer NOT NULL,
      "toolsMs" integer NOT NULL, "persistMs" integer NOT NULL, "pushMs" integer NOT NULL,
      "otherMs" integer NOT NULL,
      "viewTokens" integer NOT NULL, "viewWindowTokens" integer NOT NULL, "stepsSinceCompaction" integer NOT NULL,
      "emptyResponse" boolean NOT NULL, "parseFailed" boolean NOT NULL,
      "parseError" text, "rawText" text,
      "guardDecision" varchar(16) NOT NULL, "guardGate" varchar(16),
      "slowQueries" jsonb NOT NULL DEFAULT '[]',
      CONSTRAINT "FK_run_steps_run" FOREIGN KEY ("runId")
        REFERENCES "run_records"("id") ON DELETE CASCADE ON UPDATE NO ACTION
    )`);
    await queryRunner.query(
      `CREATE UNIQUE INDEX "idx_run_steps_run_seq" ON "run_steps" ("runId", "seq")`,
    );

    await queryRunner.query(`CREATE TABLE "run_model_calls" (
      "id" varchar(16) PRIMARY KEY NOT NULL,
      "runId" varchar(16), "stepSeq" integer, "conversationId" varchar(16),
      "traceId" varchar(64), "toolCallId" varchar(16),
      "kind" varchar(16) NOT NULL, "providerId" varchar(64) NOT NULL, "modelId" varchar(128) NOT NULL,
      "responseId" varchar(128), "finishReason" varchar(32), "attempts" integer NOT NULL DEFAULT 1,
      "promptTokens" integer, "completionTokens" integer, "cachedTokens" integer,
      "estPromptTokens" integer, "estCompletionTokens" integer,
      "usageSource" varchar(16) NOT NULL,
      "ttftMs" integer, "durationMs" integer NOT NULL, "status" varchar(8) NOT NULL,
      "errorCode" varchar(32), "units" jsonb, "createdAt" timestamp NOT NULL,
      CONSTRAINT "FK_run_model_calls_run" FOREIGN KEY ("runId")
        REFERENCES "run_records"("id") ON DELETE CASCADE ON UPDATE NO ACTION,
      CONSTRAINT "FK_run_model_calls_conversation" FOREIGN KEY ("conversationId")
        REFERENCES "conversations"("id") ON DELETE CASCADE ON UPDATE NO ACTION
    )`);
    for (const [name, cols] of [
      ['run', '("runId")'],
      ['conversation', '("conversationId", "createdAt")'],
      ['created', '("createdAt")'],
      ['model', '("modelId", "createdAt")'],
    ] as const) {
      await queryRunner.query(
        `CREATE INDEX "idx_run_model_calls_${name}" ON "run_model_calls" ${cols}`,
      );
    }

    await queryRunner.query(`CREATE TABLE "run_tool_calls" (
      "id" varchar(16) PRIMARY KEY NOT NULL,
      "runId" varchar(16) NOT NULL, "stepSeq" integer NOT NULL, "name" varchar(64) NOT NULL,
      "args" jsonb NOT NULL, "status" varchar(16) NOT NULL, "failureCategory" varchar(16),
      "errorCode" varchar(32), "error" text, "digest" jsonb,
      "durationMs" integer NOT NULL, "offloaded" boolean NOT NULL,
      "answeredBy" uuid, "startedAt" timestamp NOT NULL, "createdAt" timestamp NOT NULL,
      CONSTRAINT "FK_run_tool_calls_run" FOREIGN KEY ("runId")
        REFERENCES "run_records"("id") ON DELETE CASCADE ON UPDATE NO ACTION
    )`);
    await queryRunner.query(
      `CREATE INDEX "idx_run_tool_calls_run" ON "run_tool_calls" ("runId")`,
    );
    await queryRunner.query(
      `CREATE INDEX "idx_run_tool_calls_created" ON "run_tool_calls" ("createdAt")`,
    );
    await queryRunner.query(
      `CREATE INDEX "idx_run_tool_calls_name" ON "run_tool_calls" ("name", "createdAt")`,
    );

    await queryRunner.query(`CREATE TABLE "run_compactions" (
      "id" varchar(16) PRIMARY KEY NOT NULL,
      "runId" varchar(16) NOT NULL, "stepSeq" integer NOT NULL, "scope" varchar(16) NOT NULL,
      "cutSeq" bigint NOT NULL, "beforeTokens" integer NOT NULL, "afterTokens" integer NOT NULL,
      "archivePath" text, "modelCallId" varchar(16), "durationMs" integer NOT NULL, "createdAt" timestamp NOT NULL,
      CONSTRAINT "FK_run_compactions_run" FOREIGN KEY ("runId")
        REFERENCES "run_records"("id") ON DELETE CASCADE ON UPDATE NO ACTION
    )`);
    await queryRunner.query(
      `CREATE INDEX "idx_run_compactions_run" ON "run_compactions" ("runId")`,
    );

    await queryRunner.query(`CREATE TABLE "request_traces" (
      "traceId" varchar(64) PRIMARY KEY NOT NULL,
      "userId" uuid, "method" varchar(8) NOT NULL, "route" varchar(256) NOT NULL, "path" varchar(1024) NOT NULL,
      "mode" varchar(8) NOT NULL, "statusCode" integer, "startedAt" timestamp NOT NULL, "durationMs" integer,
      "conversationId" varchar(16), "turnId" varchar(16), "jobId" varchar(16), "rootJobId" varchar(16),
      "userAgent" varchar(256), "error" text,
      CONSTRAINT "FK_request_traces_conversation" FOREIGN KEY ("conversationId")
        REFERENCES "conversations"("id") ON DELETE CASCADE ON UPDATE NO ACTION
    )`);
    await queryRunner.query(
      `CREATE INDEX "idx_request_traces_turn" ON "request_traces" ("turnId", "startedAt")`,
    );
    await queryRunner.query(
      `CREATE INDEX "idx_request_traces_conversation" ON "request_traces" ("conversationId", "startedAt")`,
    );
    await queryRunner.query(
      `CREATE INDEX "idx_request_traces_job" ON "request_traces" ("jobId")`,
    );

    await queryRunner.query(`ALTER TABLE "jobs" ADD "traceId" varchar(64)`);
    await queryRunner.query(
      `CREATE INDEX "idx_jobs_trace" ON "jobs" ("traceId")`,
    );
    await queryRunner.query(`ALTER TABLE "jobs" DROP COLUMN "tokens"`);

    await queryRunner.query(
      `ALTER TABLE "conversations" ADD "source" varchar(16)`,
    );
    // 回填：归档目录下的会话是邮件归档，/tmp 沙箱里的 ws_ 是网页端，其余是 CLI 传的目录。
    await queryRunner.query(`UPDATE "conversations" SET "source" = CASE
      WHEN "workspacePath" LIKE '%/email-archive%' THEN 'email'
      WHEN "workspacePath" ~ '/ws_[0-9a-f]+$' THEN 'web'
      ELSE 'cli' END`);
    await queryRunner.query(
      `ALTER TABLE "conversations" ALTER COLUMN "source" SET NOT NULL`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "conversations" DROP COLUMN "source"`);
    await queryRunner.query(`ALTER TABLE "jobs" ADD "tokens" jsonb`);
    await queryRunner.query(`DROP INDEX IF EXISTS "idx_jobs_trace"`);
    await queryRunner.query(`ALTER TABLE "jobs" DROP COLUMN "traceId"`);
    for (const table of [
      'request_traces',
      'run_compactions',
      'run_tool_calls',
      'run_model_calls',
      'run_steps',
      'run_records',
    ]) {
      await queryRunner.query(`DROP TABLE IF EXISTS "${table}"`);
    }
  }
}
