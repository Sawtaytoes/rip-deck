# HA bay discovery keys on slot, not USB path

Status: Accepted  
Date: 2026-08-09  
Type: bugfix / mqtt / home-assistant  
Supersedes: —  
Superseded by: —  
Refines: [2026-07-30-tower-usb3-port-survived-the-cable-was-the-fault.md](2026-07-30-tower-usb3-port-survived-the-cable-was-the-fault.md)

## Decision

Home Assistant MQTT discovery for per-bay sensors keys on **slot**
(`slot_05_status` / unique_id `rip-deck_tower_slot_05_status`), not on the
USB port-path slug.

- **State topics** still use the runtime path slug
  (`rip-deck/tower/drive/<path slug>`) - that is where the retained bay
  payload is published.
- **Discovery object id / unique_id** use `slot_NN` when the bay has a slot,
  so a re-cable only rewrites `state_topic` on the existing HA entity.
- Unregistered bays (slot null) still fall back to the path slug.
- When the published bay set changes, discovery for removed object ids is
  **cleared** with empty retained configs so HA drops orphans instead of
  keeping path-keyed ghosts.

## Context

On 2026-07-30 the tower's USB root moved from one root port path to another
(cable replacement, same motherboard port). Discovery had been using the path
slug as `unique_id`, so HA:

1. Kept the original named entities subscribed to the **dead** topics under
   the old root.
2. Minted a second set on the live path, with raw path entity ids.

The household's dashboard view and its tray-button automation read the named
entities. A live check on 2026-08-09, with a disc ripping in slot 5, found
rip-deck `/json` and the live MQTT topic showing `ripping` / `has_disc: true`,
while the named HA sensor stayed on the old topic and read empty / unknown.

## Why

Identity for the human-facing bay is already the **slot** (number on the rack,
`config/drives.json`). The USB path is a runtime key that **will** move again
on re-cable - AGENTS.md already says `/dev/srN` is never identity and the
port path is a cached hint. Discovery `unique_id` is how HA keys an entity
for life; putting a movable path there guarantees a second entity set every
time the hub re-enumerates under a new root.

## Evidence

- Live 2026-08-09: the discovery config for slot 5 still pointed
  `state_topic` at the old root's path, while the live path's topic carried
  `state: ripping`, the disc's title, and `has_disc: true`.
- HA entity registry: the named entities were bound to unique_ids under the
  old root; the live path had a parallel set (and a third, stale topology).
- After the re-point and slot migration, the named slot 5 sensor read
  `ripping`, with the disc's title and `has_disc: true`.

## Migration (one-time, done 2026-08-09)

1. Publish slot-keyed discovery for slots 01-09 with current path state topics.
2. Clear retained path-keyed bay discovery under every old and current root.
3. Rename HA entity_ids off the `_2` suffix HA assigned during the dual-publish
   window, so the dashboard keeps its `sensor.rip_deck_NN_<model>_status`
   names.

Redeploying this code after the migration only re-publishes the same
slot-keyed configs; it does not reintroduce path-keyed unique_ids.
