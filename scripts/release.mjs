import { buildSync } from "esbuild";
import JSZip from "jszip";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const read = (path) => readFileSync(path, "utf8").replace(/\r\n/g, "\n");
const { name, version, description, license, mafiahub } = JSON.parse(
  read("package.json"),
);
export const filename = name + "-" + version + ".zip";
export const presets = ["public", "members", "role-restricted", "supporters"];
export const checksum = (bytes) =>
  createHash("sha256").update(bytes).digest("hex");

function notices(inputs) {
  const roots = new Set();
  for (const path of Object.keys(inputs)) {
    if (path.startsWith("src/")) continue;
    const match = path.match(/^(.+\/)?node_modules\/(?:@[^/]+\/)?[^/]+/);
    if (!match) throw Error("Unknown bundled source " + path);
    roots.add(match[0]);
  }
  const notices = [...roots].sort().map((root) => {
    const pkg = JSON.parse(read(root + "/package.json"));
    const files = readdirSync(root)
      .filter((file) =>
        /^(license|copyrightnotice|notice|third_party_license)(\.txt|\.md)?$/i.test(
          file,
        ),
      )
      .sort();
    const texts = files.map((file) => read(root + "/" + file));
    if (
      !texts.length &&
      ["@sapphire/snowflake", "@sapphire/async-queue"].includes(pkg.name) &&
      pkg.license === "MIT"
    )
      texts.push(
        "https://github.com/sapphiredev/utilities/blob/main/LICENSE.md\n" +
          read("docs/sapphire-license.md"),
      );
    if (!texts.length || !pkg.license)
      throw Error("Missing licence for " + pkg.name);
    return [
      pkg.name + " " + pkg.version + " (" + pkg.license + ")",
      ...texts,
    ].join("\n\n");
  });
  return [...new Set(notices)].join("\n\n");
}
export async function pack() {
  const build = buildSync({
    entryPoints: ["src/main.ts"],
    bundle: true,
    platform: "node",
    target: "node22",
    metafile: true,
    write: false,
  });
  const bundle = readFileSync("dist/server.js");
  if (!bundle.equals(build.outputFiles[0].contents))
    throw Error("Rebuild dist/server.js before packaging.");
  const zip = new JSZip();
  const add = (path, content) =>
    zip.file(name + "/" + path, content, {
      date: new Date("2000-01-01T00:00:00Z"),
      createFolders: false,
    });
  add(
    "package.json",
    JSON.stringify({ name, version, description, license, mafiahub }, null, 2) +
      "\n",
  );
  add("dist/server.js", bundle);
  add("THIRD-PARTY.txt", notices(build.metafile.inputs));
  for (const file of [
    "README.md",
    "LICENSE",
    "CHANGELOG.md",
    "docs/operations.md",
    ...presets.map((id) => "presets/" + id + ".json"),
  ])
    add(file, read(file));
  return zip.generateAsync({
    type: "nodebuffer",
    compression: "DEFLATE",
    compressionOptions: { level: 9 },
  });
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  const bytes = await pack();
  mkdirSync("release", { recursive: true });
  writeFileSync("release/" + filename, bytes);
  writeFileSync(
    "release/SHA256SUMS.txt",
    checksum(bytes) + "  " + filename + "\n",
  );
  console.log("Created release/" + filename);
}
