import { hostname } from 'node:os';

/** 实例标识(作业 owner / 租约归属):主机名 + 进程号。 */
export const instanceId = `${hostname()}:${process.pid}`;
