// 英文词典汇总。按模块分文件只是为了便于维护；键相同的词条后者覆盖前者，应保持译文一致。
import core from './en-core.js';
import engine from './en-engine.js';
import training from './en-training.js';
import main from './en-main.js';

export const EN = Object.freeze({ ...core, ...engine, ...training, ...main });
