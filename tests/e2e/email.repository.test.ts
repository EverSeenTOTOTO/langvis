import 'reflect-metadata';
import path from 'node:path';
import dotenv from 'dotenv';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { createServer } from '@/server/index';
import { EmailRepository } from '@/server/modules/email/infrastructure/persistence/email.repository';
import { DatabaseService } from '@/server/infrastructure/database/database.service';
import { EmailEntity } from '@/shared/entities/Email';

// 邮件仓储契约打真库:Message-ID 唯一索引是幂等的最后一道闸;列表不读正文与邮件头。
dotenv.config({ path: path.join(process.cwd(), '.env.development') });

let nestApp: Awaited<ReturnType<typeof createServer>>['nestApp'];
let emails: EmailRepository;
let db: DatabaseService;
const createdIds: string[] = [];
const messageId = `<e2e-${randomUUID()}@langvis.test>`;

const makeEmail = (overrides: Partial<EmailEntity> = {}): EmailEntity => {
  const email = new EmailEntity();
  email.id = `mail_${randomUUID().slice(0, 8)}`;
  email.messageId = messageId;
  email.from = 'e2e@example.com';
  email.fromName = null;
  email.to = 'to@example.com';
  email.subject = 'e2e';
  email.content = '<p>body</p>';
  email.sentAt = new Date();
  email.receivedAt = new Date();
  email.createdAt = new Date();
  email.attachmentCount = 0;
  email.attachmentNames = null;
  email.metadata = { raw: { headers: { subject: 'e2e' } } };
  email.status = 'unarchived';
  email.archivedAt = null;
  createdIds.push(email.id);
  return Object.assign(email, overrides);
};

beforeAll(async () => {
  const booted = await createServer();
  nestApp = booted.nestApp;
  emails = nestApp.get(EmailRepository, { strict: false });
  db = nestApp.get(DatabaseService, { strict: false });
}, 60_000);

afterAll(async () => {
  await db.getRepository(EmailEntity).delete(createdIds);
  await nestApp.close();
});

describe('EmailRepository —— 真库', () => {
  it('Message-ID 唯一:同一封信第二次插入撞唯一索引(23505)', async () => {
    await emails.save(makeEmail());
    await expect(emails.save(makeEmail())).rejects.toMatchObject({
      code: '23505',
    });
  });

  it('列表只带列表字段:没有正文与邮件头;详情才是整行', async () => {
    const saved = await emails.save(
      makeEmail({ messageId: `<list-${randomUUID()}@langvis.test>` }),
    );
    const { items } = await emails.list({ from: 'e2e@example.com' });
    const item = items.find(i => i.id === saved.id)!;
    expect(item).toMatchObject({
      id: saved.id,
      subject: 'e2e',
      status: 'unarchived',
    });
    // 实体上未选的列是 undefined 的类字段;客户端拿到的是 JSON,断言序列化后的形状
    const wire = JSON.parse(JSON.stringify(item));
    expect(wire).not.toHaveProperty('content');
    expect(wire).not.toHaveProperty('metadata');

    const detail = (await emails.getById(saved.id))!;
    expect(detail.content).toBe('<p>body</p>');
    expect(detail.metadata).toEqual({ raw: { headers: { subject: 'e2e' } } });
  });
});
