const assert = require("node:assert/strict");
const {test} = require("node:test");
const sharp = require("sharp");
const callPushAvatar = require("../HR-CDS/chat/utils/callPushAvatar");

test("call pushes keep profile URLs and include a bounded thumbnail for legacy inline photos", async () => {
    const photoUrl = "https://example.com/api/uploads/profile-images/caller.jpg";
    assert.equal(await callPushAvatar(photoUrl), photoUrl);
    assert.equal(await callPushAvatar("data:image/png;base64,broken"), "");

    const photo = await sharp({create: {width: 256, height: 256, channels: 3, background: "#2563eb"}}).png().toBuffer();
    const thumbnail = await callPushAvatar(`data:image/png;base64,${photo.toString("base64")}`);
    assert.match(thumbnail, /^data:image\/webp;base64,/);
    assert.ok(thumbnail.length <= 1000);
    const metadata = await sharp(Buffer.from(thumbnail.split(",")[1], "base64")).metadata();
    assert.equal(metadata.width, 64);
    assert.equal(metadata.height, 64);
});
