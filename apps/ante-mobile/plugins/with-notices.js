const fs = require("node:fs");
const path = require("node:path");
const { withXcodeProject } = require("expo/config-plugins");
const PBXFile = require("xcode/lib/pbxFile");

// Ships the open-source notices inside the app (see scripts/collect-notices.mjs).
//
// `apps/ante-mobile/notices/` is generated and git-ignored. This plugin adds it to the Xcode project as a
// *folder reference* in the app target's resources, so `expo prebuild --clean` brings it back every time, and so a
// file written into it after prebuild (the CocoaPods stage runs once pods are resolved) is still copied into the
// app by the build: a folder reference copies whatever is in the folder when Xcode builds. The result is
// `AnteMobile.app/notices/`.
//
// When the folder is missing the plugin does nothing, so `expo run:ios` for development still works. A release sets
// ANTE_REQUIRE_NOTICES=1, and then a missing or incomplete folder stops prebuild.

const FOLDER = "notices";

function problemsWith(dir) {
  if (!fs.existsSync(path.join(dir, "inventory.json"))) return "notices/inventory.json is missing: run `node scripts/collect-notices.mjs --stage pre`";
  if (!fs.existsSync(path.join(dir, "NOTICES.txt"))) return "notices/NOTICES.txt is missing";
  return null;
}

/** Adds the notices folder as a folder reference in the app target's Copy Bundle Resources. Idempotent. */
function addNoticesFolder(project, relativeToIos) {
  if (project.hasFile(relativeToIos)) return false;
  const file = new PBXFile(relativeToIos, { lastKnownFileType: "folder", sourceTree: "SOURCE_ROOT" });
  file.uuid = project.generateUuid();
  file.fileRef = project.generateUuid();
  file.target = project.getFirstTarget().uuid;
  project.addToPbxBuildFileSection(file);
  project.addToPbxResourcesBuildPhase(file);
  project.addToPbxFileReferenceSection(file);
  // The library writes fields it has no value for as the bare word `undefined`, which Xcode does not read as a number.
  const reference = project.pbxFileReferenceSection()[file.fileRef];
  for (const key of ["fileEncoding", "explicitFileType", "includeInIndex"]) delete reference[key];
  project.addToPbxGroup(file, project.getFirstProject().firstProject.mainGroup);
  return true;
}

function withNotices(config) {
  return withXcodeProject(config, (config) => {
    const dir = path.join(config.modRequest.projectRoot, FOLDER);
    const required = process.env.ANTE_REQUIRE_NOTICES === "1";
    const problem = problemsWith(dir);
    if (problem) {
      if (required) throw new Error(`with-notices: ${problem}`);
      return config;
    }
    addNoticesFolder(config.modResults, path.relative(config.modRequest.platformProjectRoot, dir));
    return config;
  });
}

module.exports = withNotices;
module.exports.addNoticesFolder = addNoticesFolder;
module.exports.FOLDER = FOLDER;
