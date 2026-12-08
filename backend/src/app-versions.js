// Latest versions of the two phone apps, read from their app.json files so the
// number a release bumps is the number /api/meta advertises. Read once at
// startup — a deploy restarts the process anyway.
//
// Render checks the repo out whole, so ../../<app>/app.json is present even
// though rootDir is backend/. If a deployment ever ships only backend/, the
// value is null and clients skip the update notice; /api/meta never fails.
const fs = require('fs');
const path = require('path');

function readVersion(app) {
  try {
    const expo = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', app, 'app.json'), 'utf8')).expo;
    return (expo && expo.version) || null;
  } catch {
    return null;
  }
}

module.exports = {
  customer: readVersion('mobile-client'),
  staff: readVersion('staff-client'),
};
