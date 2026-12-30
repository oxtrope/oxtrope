//! The rules of a frame's group effects (`LayerGroup`), checked once for both callers:
//! `submit_packet` refuses a packet that breaks them (code 2) and the compositor's `validate`
//! treats a frame that breaks them as an engine invariant (code 6). Each caller maps an
//! [`EffectFault`] to its own code.

use std::fmt;

use crate::{Blend, GroupFilter, LayerGroup};

/// One compositor group as the checker sees it: the group and its filters in order.
#[derive(Debug, Clone, Copy)]
pub struct EffectGroup<'a> {
    pub group: &'a LayerGroup,
    pub filters: &'a [GroupFilter],
}

/// One layer as the checker sees it: its group (`0` = none, `n` = `groups[n - 1]`), whether it
/// is a `Backdrop` layer, its opacity and blend.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct EffectLayer {
    pub group: u32,
    pub backdrop: bool,
    pub opacity: f64,
    pub blend: Blend,
}

/// Where the rules break: group `n` (1-based, as `LayerGroup::parent` counts) or layer `i`
/// (0-based, in Z order).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EffectAt {
    Group(usize),
    Layer(usize),
}

/// A broken rule of [`check_group_effects`]: where, and what the rule asks.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EffectFault {
    pub at: EffectAt,
    pub msg: String,
}

impl fmt::Display for EffectFault {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self.at {
            EffectAt::Group(n) => write!(f, "group {n}: {}", self.msg),
            EffectAt::Layer(i) => write!(f, "layer {i}: {}", self.msg),
        }
    }
}

/// Checks the group effects of a frame whose groups' parents come before them: finite numbers,
/// deviations (the backdrop blur's and the filters') ≥ 0, a premultiplied shadow colour; a mask
/// group that is a plain child of its group (opacity 1, blend normal, no mask, filter or backdrop
/// blur of its own) and masks only that group; a `Backdrop` layer (opacity 1, blend normal) that
/// is the first layer of its group's subtree, of a group with a backdrop blur.
pub fn check_group_effects(
    groups: &[EffectGroup<'_>],
    layers: impl IntoIterator<Item = EffectLayer>,
) -> Result<(), EffectFault> {
    let group_fault = |i: usize, msg: String| EffectFault {
        at: EffectAt::Group(i + 1),
        msg,
    };
    let finite = |v: &[f32]| v.iter().all(|x| x.is_finite());
    let mut masked_by = vec![0usize; groups.len()];
    for (i, eg) in groups.iter().enumerate() {
        let g = eg.group;
        if !(g.backdrop.is_finite() && g.backdrop >= 0.0) {
            return Err(group_fault(
                i,
                format!("backdrop blur σ {}: finite, ≥ 0", g.backdrop),
            ));
        }
        for f in eg.filters {
            let ok = match *f {
                GroupFilter::ColorMatrix(m) => finite(&m),
                GroupFilter::Blur { sigma } => sigma.is_finite() && sigma >= 0.0,
                GroupFilter::DropShadow {
                    offset,
                    sigma,
                    color: [r, gr, b, a],
                } => {
                    finite(&offset)
                        && sigma.is_finite()
                        && sigma >= 0.0
                        && (0.0..=1.0).contains(&a)
                        && [r, gr, b].iter().all(|c| (0.0..=a).contains(c))
                }
            };
            if !ok {
                return Err(group_fault(
                    i,
                    format!("filter {f:?}: finite, σ ≥ 0, a premultiplied colour"),
                ));
            }
        }
        if let Some(m) = g.mask {
            let k = m.group as usize;
            let plain = k >= 1 && k <= groups.len() && {
                let mg = &groups[k - 1];
                mg.group.parent as usize == i + 1
                    && mg.group.opacity == 1.0
                    && mg.group.blend == Blend::Normal
                    && mg.group.mask.is_none()
                    && mg.group.backdrop == 0.0
                    && mg.filters.is_empty()
            };
            if !plain || masked_by[k - 1] != 0 {
                return Err(group_fault(
                    i,
                    format!(
                        "mask group {k} is not a child of it with opacity 1, blend normal and no \
                         mask, filter or backdrop blur of its own that masks only this group"
                    ),
                ));
            }
            masked_by[k - 1] = i + 1;
        }
    }
    let mut started = vec![false; groups.len()];
    for (i, l) in layers.into_iter().enumerate() {
        let g = l.group as usize;
        if g > groups.len() {
            return Err(EffectFault {
                at: EffectAt::Layer(i),
                msg: format!("group {g} of {} groups", groups.len()),
            });
        }
        if l.backdrop {
            let ok = g >= 1
                && !started[g - 1]
                && groups[g - 1].group.backdrop > 0.0
                && l.opacity == 1.0
                && l.blend == Blend::Normal;
            if !ok {
                return Err(EffectFault {
                    at: EffectAt::Layer(i),
                    msg: format!(
                        "a Backdrop layer is the first of a group with a backdrop blur, opacity \
                         1, blend normal (group {g})"
                    ),
                });
            }
        }
        // The parents come before their children, so the walk ends.
        let mut k = g;
        while k >= 1 && !started[k - 1] {
            started[k - 1] = true;
            k = groups[k - 1].group.parent as usize;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::GroupMask;

    fn group(parent: u32) -> LayerGroup {
        LayerGroup {
            parent,
            opacity: 1.0,
            ..LayerGroup::default()
        }
    }

    fn layer(group: u32, backdrop: bool) -> EffectLayer {
        EffectLayer {
            group,
            backdrop,
            opacity: 1.0,
            blend: Blend::Normal,
        }
    }

    /// A group with its filters.
    type Group = (LayerGroup, Vec<GroupFilter>);

    fn check(groups: &[Group], layers: &[EffectLayer]) -> Option<String> {
        let views: Vec<EffectGroup<'_>> = groups
            .iter()
            .map(|(group, filters)| EffectGroup { group, filters })
            .collect();
        check_group_effects(&views, layers.iter().copied())
            .err()
            .map(|e| e.to_string())
    }

    /// Every rule of the checker, one broken at a time, next to the frame that keeps them all.
    #[test]
    fn each_broken_rule_is_a_fault_where_it_breaks() {
        let masked = |mask: GroupMask, child: LayerGroup| {
            vec![
                (
                    LayerGroup {
                        mask: Some(mask),
                        ..group(0)
                    },
                    vec![],
                ),
                (child, vec![]),
            ]
        };
        let alpha = |group| GroupMask {
            group,
            luma: false,
            destination_out: false,
        };
        let frosted = || {
            (
                LayerGroup {
                    backdrop: 2.0,
                    ..group(0)
                },
                vec![],
            )
        };
        // Valid: a mask child, a blur and a shadow, a backdrop first in its group.
        let shadow = GroupFilter::DropShadow {
            offset: [2.0, -1.0],
            sigma: 3.0,
            color: [0.0, 0.0, 0.25, 0.5],
        };
        let mut ok = masked(alpha(2), group(1));
        ok[0].1 = vec![GroupFilter::Blur { sigma: 0.0 }, shadow];
        ok.push(frosted());
        let fine = [
            layer(2, false),
            layer(1, false),
            layer(3, true),
            layer(3, false),
        ];
        assert_eq!(check(&ok, &fine), None);

        let bad_shadow = GroupFilter::DropShadow {
            offset: [2.0, -1.0],
            sigma: 3.0,
            color: [0.6, 0.0, 0.0, 0.5],
        };
        let cases: Vec<(Vec<Group>, Vec<EffectLayer>, &str)> = vec![
            (
                vec![(group(0), vec![GroupFilter::Blur { sigma: -1.0 }])],
                vec![layer(1, false)],
                "group 1: filter Blur",
            ),
            (
                vec![(group(0), vec![GroupFilter::Blur { sigma: f32::NAN }])],
                vec![],
                "group 1: filter",
            ),
            (
                vec![(group(0), vec![bad_shadow])],
                vec![],
                "group 1: filter DropShadow",
            ),
            (
                vec![(
                    group(0),
                    vec![GroupFilter::ColorMatrix([f32::INFINITY; 20])],
                )],
                vec![],
                "group 1: filter ColorMatrix",
            ),
            (
                vec![(
                    LayerGroup {
                        backdrop: -2.0,
                        ..group(0)
                    },
                    vec![],
                )],
                vec![],
                "group 1: backdrop blur σ -2",
            ),
            // The mask is the group itself, not a child, half transparent, blurred, or masks
            // two groups.
            (masked(alpha(1), group(1)), vec![], "group 1: mask group 1"),
            (masked(alpha(3), group(1)), vec![], "group 1: mask group 3"),
            (
                masked(
                    alpha(2),
                    LayerGroup {
                        opacity: 0.5,
                        ..group(1)
                    },
                ),
                vec![],
                "group 1: mask group 2",
            ),
            (
                {
                    let mut g = masked(alpha(2), group(1));
                    g[1].1 = vec![GroupFilter::Blur { sigma: 1.0 }];
                    g
                },
                vec![],
                "group 1: mask group 2",
            ),
            (
                {
                    let mut g = masked(alpha(3), group(0));
                    g[1].0.mask = Some(alpha(3));
                    g.push((group(1), vec![]));
                    g
                },
                vec![],
                "group 2: mask group 3",
            ),
            // A Backdrop layer after its group started, of a group without a backdrop blur,
            // outside a group, half transparent, or not blend normal.
            (
                vec![frosted()],
                vec![layer(1, false), layer(1, true)],
                "layer 1: a Backdrop layer",
            ),
            (
                vec![(group(0), vec![])],
                vec![layer(1, true)],
                "layer 0: a Backdrop",
            ),
            (vec![frosted()], vec![layer(0, true)], "layer 0: a Backdrop"),
            (
                vec![frosted()],
                vec![EffectLayer {
                    opacity: 0.5,
                    ..layer(1, true)
                }],
                "layer 0: a Backdrop",
            ),
            (
                vec![frosted()],
                vec![EffectLayer {
                    blend: Blend::Screen,
                    ..layer(1, true)
                }],
                "layer 0: a Backdrop",
            ),
            // A layer in a nested group starts its ancestors too.
            (
                vec![frosted(), (group(1), vec![])],
                vec![layer(2, false), layer(1, true)],
                "layer 1: a Backdrop",
            ),
            (
                vec![],
                vec![layer(1, false)],
                "layer 0: group 1 of 0 groups",
            ),
        ];
        for (groups, layers, want) in cases {
            let got = check(&groups, &layers);
            assert!(
                got.as_deref().is_some_and(|m| m.starts_with(want)),
                "{want}: {got:?}"
            );
        }
    }
}
