module.exports = {
  extends: ['@commitlint/config-conventional'],
  rules: {
    // CJK subjects with acronyms (ReAct, SSE) trip the case heuristics; not worth the friction.
    'subject-case': [0],
  },
};
