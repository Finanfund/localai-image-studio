// Native phone thumbnails are no-store. Keep the actual decoded element and
// its ready flag together, within the current catalog's bounded grid pool.
export function watchPhoneTile(image, path) {
  let current = true;
  const loaded = () => image.getAttribute("src") === path && image.complete && image.naturalWidth > 0;
  function hide() {
    delete image.dataset.tileReady;
  }
  function reveal() {
    if (current && loaded()) image.dataset.tileReady = "true";
  }
  function ready() {
    if (!loaded()) return;
    // Some WebViews reject decode() for a successfully loaded image when
    // detaching it. A subsequent mount checks its own source and dimensions.
    if (image.decode) image.decode().then(reveal, reveal);
    else reveal();
  }
  image.addEventListener("load", ready);
  image.addEventListener("error", hide);
  if (!loaded()) hide();
  else if (!image.dataset.tileReady) ready();
  return () => {
    current = false;
    image.removeEventListener("load", ready);
    image.removeEventListener("error", hide);
  };
}

export function retainAlbumThumbnail(pool, thumb, image) {
  // A fling can discard hundreds of buffered placeholders before they reach
  // the queue head. They have no pixels to reuse and would evict hot rows.
  if (!thumb || !image.hasAttribute("src") || (image.complete && !image.naturalWidth)) return;
  pool.delete(thumb);
  pool.set(thumb,image);
  if (pool.size > 240) pool.delete(pool.keys().next().value);
}
