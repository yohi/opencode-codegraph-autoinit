import { autoinit } from "../src/autoinit.ts";
const root = process.argv[2];
console.log(await autoinit({ root, directory: root, log: () => {} }));
