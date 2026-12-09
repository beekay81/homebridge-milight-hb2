# homebridge-milight (Homebridge 2 port)

Port of [dotsam/homebridge-milight](https://github.com/dotsam/homebridge-milight) (dev branch, 1.2.1-beta1)
for Homebridge 1.8+ / 2.x and Node 20/22/24.

The config format is unchanged (platform `MiLight`, `bridges` with `ip_address`, `version`, `delay`, `repeat`,
`debounceTime`, `use8Zone`, `lights`). It stays a static platform, so existing accessories keep their
HomeKit identity (names, rooms, scenes, automations).
