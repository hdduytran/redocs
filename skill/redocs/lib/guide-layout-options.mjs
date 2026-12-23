// Options of the "guide" layout (book.json "layout": "guide"): a book for the end users of a product
// (user guide, tutorials) instead of the people who design it. Labels follow the book language.

export const isGuide = (config) => config?.layout === 'guide';

/** The Ask AI panel asks the reader for their own model and key, so a guide shows it only when asked to. */
export const chatEnabled = (config) => config?.chat?.enabled ?? !isGuide(config);

const LABELS = {
  en: {
    skip: 'Skip to content', menu: 'Show or hide the contents', contents: 'Contents', search: 'Search the guide', searchHint: 'Search…', noResults: 'No results',
    theme: 'Switch light and dark', onThisPage: 'On this page', previous: 'Previous', next: 'Next', updated: 'Updated', appliesTo: 'Applies to',
    audience: 'My role', allAudiences: 'All roles', forAudience: 'For', pageNav: 'Previous and next page', note: 'Note', tip: 'Tip', warning: 'Warning', zoom: 'Open the full-size image', home: 'Home',
  },
  vi: {
    skip: 'Tới nội dung chính', menu: 'Hiện hoặc ẩn mục lục', contents: 'Mục lục', search: 'Tìm trong hướng dẫn', searchHint: 'Tìm kiếm…', noResults: 'Không có kết quả',
    theme: 'Đổi giao diện sáng, tối', onThisPage: 'Trong trang này', previous: 'Trang trước', next: 'Trang sau', updated: 'Cập nhật', appliesTo: 'Áp dụng cho',
    audience: 'Vai trò của tôi', allAudiences: 'Tất cả vai trò', forAudience: 'Dành cho', pageNav: 'Trang trước và trang sau', note: 'Lưu ý', tip: 'Mẹo', warning: 'Cẩn thận', zoom: 'Mở ảnh cỡ đầy đủ', home: 'Trang chủ',
  },
};

export function guideLabels(config) {
  return LABELS[(config.language || 'en').slice(0, 2)] || LABELS.en;
}

/** Page ids in reading order: chapter by chapter. */
export function readingOrder(book) {
  return (book.config.chapters || []).flatMap((c) => c.pages).filter((id) => book.pages.has(id));
}

export function audienceLabels(book, page) {
  const known = new Map((book.config.audiences || []).map((a) => [a.id, a.label]));
  return (page?.meta.audiences || []).map((id) => known.get(id)).filter(Boolean);
}
