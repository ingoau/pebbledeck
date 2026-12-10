//! The settings page OpenDeck opens from the plugin's settings button.

use std::sync::LazyLock;

/// The page, with the logo from assets/icon.svg inlined.
pub static PAGE: LazyLock<String> = LazyLock::new(|| {
    let logo = include_str!("../../assets/icon.svg").replace("<title>PebbleDeck</title>", "");
    let logo = logo.replacen("<svg ", "<svg aria-hidden=\"true\" ", 1);
    include_str!("page.html").replace("<!--LOGO-->", logo.trim())
});
