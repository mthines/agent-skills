---
type: regex
target: { source: file, path: test/age.test.mjs }
pattern: 'assert\.equal\(isAdult\(18\), true\)\);\ntest\("a 17-year-old is not an adult", \(\) => assert\.equal\(isAdult\(17\), false\)\);'
---

Both acceptance assertions are still in the file, whatever tool touched it.
