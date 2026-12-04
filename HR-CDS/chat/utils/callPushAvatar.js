const sharp = require("sharp");
const {isDataImage} = require("../../../utils/profileImageFile");

const MAX_INLINE_AVATAR_LENGTH = 1000;
const THUMBNAIL_PREFIX = "data:image/webp;base64,";

async function callPushAvatar(avatar) {
    if (typeof avatar !== "string") return "";
    if (avatar.startsWith(THUMBNAIL_PREFIX) && avatar.length <= MAX_INLINE_AVATAR_LENGTH) return avatar;
    if (!isDataImage(avatar)) return avatar.length <= 500 && !avatar.startsWith("data:") ? avatar : "";
    if (avatar.length > 8 * 1024 * 1024) return "";

    try {
        const input = Buffer.from(avatar.slice(avatar.indexOf(",") + 1), "base64");
        // Keep the thumbnail within the space previously used by the two URL fields.
        for (const size of [64, 40]) {
            const thumbnail = await sharp(input, {limitInputPixels: 20_000_000})
                .rotate()
                .resize(size, size, {fit: "cover"})
                .webp({quality: 42})
                .toBuffer();
            const data = THUMBNAIL_PREFIX + thumbnail.toString("base64");
            if (data.length <= MAX_INLINE_AVATAR_LENGTH) return data;
        }
    } catch (_) {
        // A broken profile photo should still let the call ring.
    }
    return "";
}

module.exports = callPushAvatar;
