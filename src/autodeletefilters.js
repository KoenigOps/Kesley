/** Auto delete filters people can pick (no imports, so the settings schema can use this list). Word filters are stored as "contains:word". */
const FILTERS = {
  images: 'Has a picture, video or file',
  'no-images': 'Has no picture, video or file',
  links: 'Has a link',
  'no-links': 'Has no link',
  embeds: 'Has an embed',
  'text-only': 'Only text (no pictures, files or links)',
  bots: 'Sent by a bot',
  members: 'Sent by a member (not a bot)',
  replies: 'Is a reply',
  stickers: 'Has a sticker',
  contains: 'Contains a word…',
};

module.exports = { FILTERS };
