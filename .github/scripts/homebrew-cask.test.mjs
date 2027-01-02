import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const CASK_TEMPLATE_PATH = fileURLToPath(
  new URL("../../packaging/homebrew/gitduda.rb.template", import.meta.url),
);
const PUBLISH_WORKFLOW_PATH = fileURLToPath(
  new URL("../workflows/publish-packages.yml", import.meta.url),
);

const caskTemplate = readFileSync(CASK_TEMPLATE_PATH, "utf8").replaceAll(
  "\r\n",
  "\n",
);
const publishWorkflow = readFileSync(PUBLISH_WORKFLOW_PATH, "utf8").replaceAll(
  "\r\n",
  "\n",
);

test("Homebrew cask template preserves placeholders and renders identically to publish-packages.yml", () => {
  assert.match(caskTemplate, /^\s*version "__VERSION__"$/m);
  assert.match(caskTemplate, /^\s*sha256 "__SHA256__"$/m);

  assert.match(
    publishWorkflow,
    /sed -e "s\/__VERSION__\/\$\{VERSION\}\/g" -e "s\/__SHA256__\/\$\{SHA256\}\/g" \\\r?\n\s+packaging\/homebrew\/gitduda\.rb\.template > tap\/Casks\/gitduda\.rb/,
  );

  const sampleVersion = "1.7.0";
  const sampleSha256 = "a".repeat(64);
  const rendered = caskTemplate
    .replaceAll("__VERSION__", sampleVersion)
    .replaceAll("__SHA256__", sampleSha256);

  assert.ok(!rendered.includes("__VERSION__"));
  assert.ok(!rendered.includes("__SHA256__"));
  assert.match(rendered, new RegExp(`^\\s*version "${sampleVersion}"$`, "m"));
  assert.match(rendered, new RegExp(`^\\s*sha256 "${sampleSha256}"$`, "m"));
});

test("Homebrew cask template defines required metadata and Gatekeeper caveats", () => {
  assert.match(caskTemplate, /^cask "gitduda" do$/m);
  assert.match(
    caskTemplate,
    /^\s*url "https:\/\/github\.com\/rdias612\/gitduda\/releases\/download\/v#\{version\}\/Gitduda_#\{version\}_aarch64\.dmg"$/m,
  );
  assert.match(caskTemplate, /^\s*livecheck do$/m);
  assert.match(caskTemplate, /^\s*auto_updates true$/m);
  assert.match(caskTemplate, /^\s*depends_on arch: :arm64$/m);
  assert.match(caskTemplate, /^\s*depends_on macos: ">= :big_sur"$/m);
  assert.match(caskTemplate, /^\s*app "Gitduda\.app"$/m);
  assert.match(caskTemplate, /^\s*zap trash: \[$/m);

  const caveatsMatch = caskTemplate.match(
    /^\s*caveats <<~EOS\r?\n([\s\S]*?)^\s*EOS$/m,
  );
  assert.ok(caveatsMatch, "cask template must define a caveats <<~EOS block");

  const caveatsBody = caveatsMatch[1];
  assert.match(
    caveatsBody,
    /brew install --cask --no-quarantine rdias612\/gitduda\/gitduda/,
  );
  assert.match(caveatsBody, /xattr -cr \/Applications\/Gitduda\.app/);
});

test("DMG asset filename stays aligned between Homebrew cask template and publish-packages.yml", () => {
  const caskDmgMatch = caskTemplate.match(/Gitduda_#\{version\}_aarch64\.dmg/);
  assert.ok(
    caskDmgMatch,
    "cask template URL must reference Gitduda_#{version}_aarch64.dmg",
  );

  const preflightIdx = publishWorkflow.indexOf("preflight:");
  const homebrewIdx = publishWorkflow.indexOf("\n  homebrew:");
  assert.notEqual(preflightIdx, -1, "preflight job should exist");
  assert.notEqual(homebrewIdx, -1, "homebrew job should exist");

  const preflightJob = publishWorkflow.slice(preflightIdx, homebrewIdx);
  const homebrewJob = publishWorkflow.slice(homebrewIdx);

  assert.match(preflightJob, /"Gitduda_\$\{VERSION\}_aarch64\.dmg"/);
  assert.match(
    homebrewJob,
    /releases\/download\/\$\{TAG\}\/Gitduda_\$\{VERSION\}_aarch64\.dmg"/,
  );
});
