// Copyright 2018 the Resvg Authors
// SPDX-License-Identifier: Apache-2.0 OR MIT

mod clippath;
mod converter;
mod filter;
mod image;
mod marker;
mod mask;
mod options;
mod paint_server;
mod shapes;
mod style;
mod svgtree;
mod switch;
mod units;
mod use_node;

#[cfg(feature = "text")]
mod text;
#[cfg(feature = "text")]
pub(crate) use converter::Cache;
pub use image::{ImageHrefDataResolverFn, ImageHrefResolver, ImageHrefStringResolverFn};
pub use svgtree::limits::Drawn;
pub use options::{DEFAULT_MAX_DEPTH, Options, Resolvers};
#[cfg(feature = "writer")]
pub(crate) use svgtree::{AId, EId};

/// List of all errors.
#[derive(Debug)]
pub enum Error {
    /// Only UTF-8 content are supported.
    NotAnUtf8Str,

    /// `svgz` feature is required to parse SVGZ data.
    SvgzFeatureNotEnabled,

    /// Compressed SVG must use the GZip algorithm.
    MalformedGZip,

    /// We do not allow SVG with more than 1_000_000 elements for security reasons.
    ElementsLimitReached,

    /// SVG doesn't have a valid size.
    ///
    /// Occurs when width and/or height are <= 0.
    ///
    /// Also occurs if width, height and viewBox are not set.
    InvalidSize,

    /// Oxtrope: the document takes more to draw than a limit allows; the message says which.
    LimitReached(String),

    /// Failed to parse an SVG data.
    ParsingFailed(roxmltree::Error),
}

impl From<roxmltree::Error> for Error {
    fn from(e: roxmltree::Error) -> Self {
        Error::ParsingFailed(e)
    }
}

impl std::fmt::Display for Error {
    fn fmt(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
        match *self {
            Error::NotAnUtf8Str => {
                write!(f, "provided data has not an UTF-8 encoding")
            }
            Self::SvgzFeatureNotEnabled => {
                write!(f, "enable svgz cargo feature to decode SVGZ data")
            }
            Error::MalformedGZip => {
                write!(f, "provided data has a malformed GZip content")
            }
            Error::ElementsLimitReached => {
                write!(f, "the maximum number of SVG elements has been reached")
            }
            Error::LimitReached(ref why) => {
                write!(f, "{}", why)
            }
            Error::InvalidSize => {
                write!(f, "SVG has an invalid size")
            }
            Error::ParsingFailed(ref e) => {
                write!(f, "SVG data parsing failed cause {}", e)
            }
        }
    }
}

impl std::error::Error for Error {}

pub(crate) trait OptionLog {
    fn log_none<F: FnOnce()>(self, f: F) -> Self;
}

impl<T> OptionLog for Option<T> {
    #[inline]
    fn log_none<F: FnOnce()>(self, f: F) -> Self {
        self.or_else(|| {
            f();
            None
        })
    }
}

impl crate::Tree {
    /// Parses `Tree` from an SVG data.
    ///
    /// Can contain an SVG string or a gzip compressed data.
    pub fn from_data(data: &[u8], opt: &Options, resolvers: &Resolvers) -> Result<Self, Error> {
        if data.starts_with(&[0x1f, 0x8b]) {
            #[cfg(feature = "svgz")]
            {
                let data = decompress_svgz(data)?;
                let text = std::str::from_utf8(&data).map_err(|_| Error::NotAnUtf8Str)?;
                Self::from_str(text, opt, resolvers)
            }

            #[cfg(not(feature = "svgz"))]
            Err(Error::SvgzFeatureNotEnabled)
        } else {
            let text = std::str::from_utf8(data).map_err(|_| Error::NotAnUtf8Str)?;
            Self::from_str(text, opt, resolvers)
        }
    }

    /// Similar to the `from_data` method, except that it ignores all `image` elements linking to
    /// external files, as required by the SVG specification when SVG files are loaded
    /// for `<image href="..." />` tags.
    pub fn from_data_nested(
        data: &[u8],
        opt: &Options,
        resolvers: &Resolvers,
    ) -> Result<Self, Error> {
        let nested_opt = Options {
            resources_dir: None,
            dpi: opt.dpi,
            font_size: opt.font_size,
            languages: opt.languages.clone(),
            shape_rendering: opt.shape_rendering,
            text_rendering: opt.text_rendering,
            image_rendering: opt.image_rendering,
            default_size: opt.default_size,
            max_depth: opt.max_depth,
            ..Options::default()
        };
        let nested_resolvers = Resolvers {
            image_href: ImageHrefResolver {
                resolve_data: Box::new(|a, b, c, d| {
                    (resolvers.image_href.resolve_data)(a, b, c, d)
                }),
                // External images should be ignored.
                resolve_string: Box::new(|_, _, _| None),
            },
            #[cfg(feature = "text")]
            font: resolvers.font,
        };

        Self::from_data(data, &nested_opt, &nested_resolvers)
    }

    /// Parses `Tree` from an SVG string.
    pub fn from_str(text: &str, opt: &Options, resolvers: &Resolvers) -> Result<Self, Error> {
        // The XML document is no longer needed once `svgtree` is built, so drop it
        // before the conversion to lower the peak memory usage.
        let doc = {
            let xml = parse_xml(text, true)?;
            svgtree::Document::parse_tree(&xml, opt.style_sheet.as_deref(), opt.max_depth, &opt.images, opt.max_steps)?
        };

        self::converter::convert_doc(&doc, opt, resolvers)
    }

    /// Parses `Tree` from `roxmltree::Document`.
    pub fn from_xmltree(
        doc: &roxmltree::Document,
        opt: &Options,
        resolvers: &Resolvers,
    ) -> Result<Self, Error> {
        let doc = svgtree::Document::parse_tree(doc, opt.style_sheet.as_deref(), opt.max_depth, &opt.images, opt.max_steps)?;
        self::converter::convert_doc(&doc, opt, resolvers)
    }
}

/// Oxtrope: the most attributes of one element: `roxmltree` compares each with all before it, 7 s for
/// 60,000. Editors write some 30 (the root and the page settings of Inkscape).
const MAX_ATTRIBUTES: usize = 1000;

/// Oxtrope: the most namespace prefixes of a document: `roxmltree` copies all that are in scope to each
/// element that declares one, 2 GB for 10,000 and a file of 1 MB. Editors write some 15.
const MAX_PREFIXES: usize = 256;

/// Oxtrope: parses the XML of a document. Every document is read here, so its tags are looked at
/// before `roxmltree` keeps them.
pub fn parse_xml(text: &str, allow_dtd: bool) -> Result<roxmltree::Document<'_>, Error> {
    check_tags(text)?;
    let opts = roxmltree::ParsingOptions {
        allow_dtd,
        ..Default::default()
    };
    roxmltree::Document::parse_with_options(text, opts).map_err(Error::ParsingFailed)
}

/// Oxtrope: refuses a document over [`MAX_ATTRIBUTES`] or [`MAX_PREFIXES`]. A value cannot hold a `<`, so
/// each one that no `!` or `?` follows is looked at as the start of a tag, also in a comment or a DTD,
/// where it is none; prefixes count wherever `xmlns:` stands. What is not well-formed is for the parser,
/// which stops there.
fn check_tags(text: &str) -> Result<(), Error> {
    let mut prefixes = std::collections::HashSet::new();
    for (at, declares) in text.match_indices("xmlns:") {
        let ends = |c: char| matches!(c, '=' | ':') || c.is_ascii_whitespace();
        prefixes.extend(text[at + declares.len()..].split(ends).next());
        if prefixes.len() > MAX_PREFIXES {
            return Err(Error::LimitReached(format!(
                "it declares more than {MAX_PREFIXES} namespace prefixes, the limit"
            )));
        }
    }
    // An attribute takes at least 4 bytes: a name, `=` and a quoted value.
    let long = |tag: &&str| tag.len() > 4 * MAX_ATTRIBUTES && !tag.starts_with(['!', '?']);
    for mut tag in text.split('<').filter(long) {
        let mut attributes = 0;
        while let Some((name, value)) = tag.split_once('=')
            && !name.contains('>')
        {
            attributes += 1;
            if attributes > MAX_ATTRIBUTES {
                return Err(Error::LimitReached(format!(
                    "one of its elements has more than {MAX_ATTRIBUTES} attributes, the limit"
                )));
            }
            let value = value.trim_ascii_start();
            let quote = value.chars().next().filter(|c| matches!(c, '"' | '\''));
            let Some(end) = quote.and_then(|quote| value[1..].find(quote)) else {
                break;
            };
            tag = &value[end + 2..];
        }
    }
    Ok(())
}

/// Decompresses an SVGZ file.
#[cfg(feature = "svgz")]
pub fn decompress_svgz(data: &[u8]) -> Result<Vec<u8>, Error> {
    use std::io::Read;

    let mut decoder = flate2::read::GzDecoder::new(data);
    let mut decoded = Vec::with_capacity(data.len() * 2);
    decoder
        .read_to_end(&mut decoded)
        .map_err(|_| Error::MalformedGZip)?;
    Ok(decoded)
}

#[inline]
pub(crate) fn f32_bound(min: f32, val: f32, max: f32) -> f32 {
    debug_assert!(min.is_finite());
    debug_assert!(max.is_finite());

    if val > max {
        max
    } else if val >= min {
        val
    } else {
        // Catches `val < min` as well as a NaN `val`.
        min
    }
}
