"use strict";

const Milight = require("node-milight-promise");

const MilightController = Milight.MilightController;
const MilightHelper = Milight.helper;

const PLUGIN_NAME = "homebridge-milight-hb2";
const PLATFORM_NAME = "MiLight";

const LIGHT_TYPES = ["fullColor", "rgbw", "rgb", "white", "bridge"];
const COLOR_TYPES = ["fullColor", "fullColor8Zone", "rgbw", "rgb", "bridge"];
const FULL_COLOR_TYPES = ["fullColor", "fullColor8Zone"];
const COLOR_TEMP_TYPES = ["fullColor", "fullColor8Zone", "white"];

// maxValue 370 = 2700K (1000000/2700), minValue 153 = 6500K (1000000/6500)
const CT_MIN = 153;
const CT_MAX = 370;

// Order matters: this is the order in which changed characteristics are sent to the bulb
const UPDATE_ORDER = ["On", "Saturation", "ColorTemperature", "Hue", "Brightness"];

let hap;

module.exports = (api) => {
  hap = api.hap;
  api.registerPlatform(PLUGIN_NAME, PLATFORM_NAME, MiLightPlatform);
};

function isSkipped(name) {
  return name === null || name === undefined || name === "";
}

class MiLightPlatform {
  constructor(log, config, api) {
    this.log = log;
    this.config = config || {};
    this.api = api;
  }

  // Static platform: keeps the HomeKit identity of existing accessories (rooms, scenes, automations)
  accessories(callback) {
    const foundBulbs = [];
    const buses = new Map();
    const bridges = Array.isArray(this.config.bridges) ? this.config.bridges : [];

    if (bridges.length === 0) {
      this.log.error("No bridges defined.");
    }

    for (const bridgeConfig of bridges) {
      this.setupBridge(bridgeConfig, buses, foundBulbs);
    }

    if (foundBulbs.length === 0) {
      this.log.error("No valid bulbs found in any bridge.");
    }

    // Catch errors from node-milight-promise
    for (const [host, bus] of buses) {
      Promise.resolve(bus.controller.ready()).catch((e) => {
        this.log.error("[%s] %s", host, e && e.message ? e.message : e);
      });
    }

    callback(foundBulbs);
  }

  setupBridge(bridgeConfig, buses, foundBulbs) {
    // Construct or parse unique bridge host address
    let ip = bridgeConfig.ip_address;
    let port = bridgeConfig.port;
    let host;

    if (bridgeConfig.host) {
      const hostBits = String(bridgeConfig.host).split(":");
      host = bridgeConfig.host;
      ip = hostBits[0];
      port = hostBits[1] ? parseInt(hostBits[1], 10) : undefined;
    } else {
      host = ip || "";
      if (port) {
        host += ":" + port;
      }
    }

    const lights = bridgeConfig.lights;
    if (!lights || Object.keys(lights).length === 0) {
      this.log.error("Could not read any lights from bridge %s", host);
      return;
    }

    // Defaults to v2 as those are the commands that previous versions of the plugin used
    const version = bridgeConfig.version || "v2";
    const debounceTime = bridgeConfig.debounceTime || 150;
    let use8Zone = bridgeConfig.use8Zone;

    const bridgeBulbs = [];

    for (const lightType of Object.keys(lights)) {
      const names = lights[lightType];

      if (!LIGHT_TYPES.includes(lightType)) {
        this.log.error("Invalid bulb type '%s' specified.", lightType);
        continue;
      }
      if (version !== "v6" && ["fullColor", "bridge"].includes(lightType)) {
        this.log.error("Bulb type '%s' only available with v6 bridge!", lightType);
        continue;
      }
      if (!Array.isArray(names) || names.length < 1) {
        this.log.error("No bulbs found in '%s' configuration.", lightType);
        continue;
      }

      let zonesLength = names.length;

      if (["rgb", "bridge"].includes(lightType) && zonesLength > 1) {
        this.log.warn("Bulb type '%s' only supports a single zone. Only the first defined bulb will be used.", lightType);
        zonesLength = 1;
      } else if (zonesLength > 4) {
        if (version !== "v6") {
          this.log.warn("Only a maximum of 4 zones per bulb type are supported per bridge. Only recognizing the first 4 zones.");
          zonesLength = 4;
        } else if (lightType === "fullColor") {
          if (use8Zone === undefined) {
            this.log.info("More than 4 fullColor bulbs added to a v6 bridge, enabling 8-zone support. May not work with all bridges/bulbs. Set the `use8Zone` property of the bridge config to either silence this message or disable this functionality.");
            use8Zone = true;
          }
          if (use8Zone === false) {
            zonesLength = 4;
          } else if (zonesLength > 8) {
            this.log.warn("Only a maximum of 8 zones per bulb type are supported per bridge. Only recognizing the first 8 zones.");
            zonesLength = 8;
          }
        } else {
          this.log.warn("Only a maximum of 4 zones per bulb type are supported. Only recognizing the first 4 zones.");
          zonesLength = 4;
        }
      }

      // One controller per physical bridge, shared by all zones/bulb types defined for it
      let bus = buses.get(host);
      if (!bus) {
        const controller = new MilightController({
          ip: ip,
          port: port,
          host: host,
          delayBetweenCommands: bridgeConfig.delay,
          commandRepeat: bridgeConfig.repeat,
          type: version,
          fullSync: bridgeConfig.fullSync || false,
          sendKeepAlives: bridgeConfig.sendKeepAlives,
          sessionTimeout: bridgeConfig.sessionTimeout,
          commands: Milight.commands,
        });

        let commands = Milight.commands;
        if (version === "v6") {
          commands = Milight.commandsV6;
        } else if (version === "v3") {
          commands = Milight.commands2;
        }
        controller.commands = commands;

        bus = {
          host: host,
          version: version,
          controller: controller,
          commands: commands,
          // Used to keep track of the last targeted bulb
          lastSent: "",
        };
        buses.set(host, bus);
      }

      for (let i = 0; i < zonesLength; i++) {
        if (isSkipped(names[i])) {
          continue;
        }

        const bulb = new MiLightAccessory(this, bus, {
          name: String(names[i]),
          type: (lightType === "fullColor" && use8Zone === true) ? "fullColor8Zone" : lightType,
          zone: i + 1,
          debounceTime: debounceTime,
        });
        foundBulbs.push(bulb);
        bridgeBulbs.push(bulb);
      }
    }

    this.setupEffects(bridgeConfig, version, bridgeBulbs, foundBulbs);
  }

  // Effects are exposed as one switch per effect. Only rgbw bulbs on v2/v3 bridges are supported:
  // these bridges can't select an effect directly, only "next effect", so `mode` is the number of
  // "next effect" presses after switching the bulb to white mode.
  setupEffects(bridgeConfig, version, bridgeBulbs, foundBulbs) {
    const effects = Array.isArray(bridgeConfig.effects) ? bridgeConfig.effects : [];

    for (const effect of effects) {
      if (!effect || isSkipped(effect.name) || isSkipped(effect.light)) {
        this.log.error("Effects need a 'name' and a 'light'.");
        continue;
      }

      const name = String(effect.name);
      const bulb = bridgeBulbs.find((b) => b.name === String(effect.light));
      const mode = parseInt(effect.mode, 10);

      if (!bulb) {
        this.log.error("Effect '%s': light '%s' not found on this bridge.", name, effect.light);
      } else if (version === "v6" || bulb.type !== "rgbw") {
        this.log.warn("Effect '%s': effects are only supported for rgbw bulbs on v2/v3 bridges.", name);
      } else if (!(mode >= 1 && mode <= 9)) {
        this.log.error("Effect '%s': 'mode' must be a number from 1 to 9.", name);
      } else if (foundBulbs.some((a) => a.name === name)) {
        this.log.error("Effect '%s': the name is already used by another accessory, please choose a unique one.", name);
      } else {
        if (bridgeConfig.repeat > 1) {
          this.log.warn("Effect '%s': 'repeat' should be 1 for this bridge, otherwise 'next effect' is sent several times.", name);
        }
        const accessory = new MiLightEffectAccessory(this, bulb, name, mode);
        bulb.effects.push(accessory);
        foundBulbs.push(accessory);
      }
    }
  }
}

class MiLightAccessory {
  constructor(platform, bus, bulbConfig) {
    this.log = platform.log;
    this.platformName = platform.config.name || PLATFORM_NAME;

    this.name = bulbConfig.name;
    this.zone = bulbConfig.zone;
    this.type = bulbConfig.type;
    this.debounceTime = bulbConfig.debounceTime;

    this.bus = bus;
    this.version = bus.version;
    this.commands = bus.commands;

    // Last values we actually sent to the bulb (order is important)
    // Should match HAP Characteristic.getDefaultValue()
    this.state = {
      On: false,
      Saturation: 0,
      ColorTemperature: CT_MIN,
      Hue: 0,
      Brightness: 100,
      colorMode: false, // Default to white mode
      whiteBrightness: 100,
      colorBrightness: 100,
    };

    this.timer = null;
    this.effects = [];
    this.activeEffect = null;
    this.brightnessRequested = false;
    this.createServices();
  }

  // ---------------------------------------------------------------- HomeKit

  createServices() {
    const { Service, Characteristic } = hap;

    this.informationService = new Service.AccessoryInformation();
    this.informationService
      .setCharacteristic(Characteristic.Manufacturer, this.platformName)
      .setCharacteristic(Characteristic.Model, this.type)
      .setCharacteristic(Characteristic.SerialNumber, `${this.bus.host || "broadcast"}-${this.type}-${this.zone}`);

    this.service = new Service.Lightbulb(this.name);

    // All "set" events only schedule a debounced update, which then goes through the
    // changed characteristics in the correct order and sends the commands to the bridge.
    this.service.getCharacteristic(Characteristic.On)
      .onSet((value) => this.scheduleUpdate("On", value));

    this.service.getCharacteristic(Characteristic.Brightness)
      .onSet((value) => this.scheduleUpdate("Brightness", value));

    if (COLOR_TYPES.includes(this.type)) {
      this.service.getCharacteristic(Characteristic.Saturation)
        .onSet((value) => this.scheduleUpdate("Saturation", value));

      this.service.getCharacteristic(Characteristic.Hue)
        .onSet((value) => this.scheduleUpdate("Hue", value));
    }

    if (COLOR_TEMP_TYPES.includes(this.type)) {
      this.service.getCharacteristic(Characteristic.ColorTemperature)
        .setProps({ minValue: CT_MIN, maxValue: CT_MAX })
        .updateValue(CT_MIN)
        .onSet((value) => this.scheduleUpdate("ColorTemperature", value));
    }
  }

  getServices() {
    return [this.informationService, this.service];
  }

  identify() {
    this.log.info("[%s] Identify requested!", this.name);
  }

  scheduleUpdate(characteristic, value) {
    this.log.debug("[%s] Received HomeKit request to set %s to %s", this.name, characteristic, value);

    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      try {
        this.updateBulb();
      } catch (e) {
        this.log.error("[%s] Failed to update bulb: %s", this.name, e && e.message ? e.message : e);
      }
    }, this.debounceTime);
  }

  charValue(characteristic) {
    return this.service.getCharacteristic(hap.Characteristic[characteristic]).value;
  }

  // ------------------------------------------------------------ bridge I/O

  send(commands) {
    Promise.resolve(this.bus.controller.sendCommands(commands)).catch((e) => {
      this.log.error("[%s] %s", this.name, e && e.message ? e.message : e);
    });
  }

  pause(ms) {
    Promise.resolve(this.bus.controller.pause(ms)).catch((e) => {
      this.log.error("[%s] %s", this.name, e && e.message ? e.message : e);
    });
  }

  // Zone is the first argument for everything except the v6 "bridge" bulb and the older bridge versions
  usesZoneArgument() {
    return this.version === "v6" && this.type !== "bridge";
  }

  // ------------------------------------------------------------- updating

  updateBulb() {
    this.brightnessRequested = this.service.testCharacteristic(hap.Characteristic.Brightness)
      && this.charValue("Brightness") !== this.state.Brightness;

    for (const characteristic of UPDATE_ORDER) {
      if (!this.service.testCharacteristic(hap.Characteristic[characteristic])) {
        continue;
      }

      const value = this.charValue(characteristic);

      if (characteristic === "On") {
        this.updatePower(value);
        continue;
      }

      if (this.state[characteristic] === value) {
        this.log.debug("[%s] Characteristic %s is already set to %s, no action taken", this.name, characteristic, value);
        continue;
      }

      if (characteristic === "Brightness" && value === 0) {
        // Some controllers (e.g. Google Home) leave HomeKit's brightness at 0 after "off".
        // Switching off is handled by the On characteristic, so a brightness of 0 must never
        // switch the bulb off again right after it was switched on.
        if (this.charValue("On")) {
          this.log.debug("[%s] Ignoring brightness 0 while the bulb is on, keeping %s", this.name, this.state.Brightness);
          this.service.updateCharacteristic(hap.Characteristic.Brightness, this.state.Brightness);
        }
        continue;
      }

      if (characteristic === "Hue" && this.charValue("Saturation") === 0) {
        this.state.Hue = value;
        this.log.debug("[%s] Not setting bulb hue to %d as we've already put the bulb in white mode (saturation == 0)", this.name, value);
        continue;
      }

      this.state[characteristic] = this["set" + characteristic](value);
    }
  }

  updatePower(on) {
    const brightness = this.charValue("Brightness");

    if (on && brightness > 0 && brightness <= 5 && this.type !== "rgb") {
      // Bulb is to be set to night mode instead of being switched on normally
      if (!this.state.On || this.state.Brightness !== brightness) {
        this.setNightMode();
        this.state.Brightness = brightness;
      } else {
        this.log.debug("[%s] Bulb already in night mode, avoiding sending 'on' command", this.name);
      }
      this.state.On = true;
      return;
    }

    this.setOn(on);
  }

  setOn(value) {
    if (value) {
      if (this.bus.lastSent === this.type + this.zone) {
        this.log.debug("[%s] Omitting 'on' command as we've sent it to this bulb most recently", this.name);
      } else {
        this.log.info("[%s] Setting power state to on", this.name);
        this.bus.lastSent = this.type + this.zone;
        this.send(this.commands[this.type].on(this.zone));
      }
    } else {
      this.log.info("[%s] Setting power state to off", this.name);
      this.stopActiveEffect();
      this.bus.lastSent = "";
      this.send(this.commands[this.type].off(this.zone));
    }

    this.state.On = value;
    return value;
  }

  // Makes sure the right bulb is addressed (and HomeKit knows it is on) before sending other commands
  ensureOn() {
    this.setOn(true);
    this.service.updateCharacteristic(hap.Characteristic.On, true);
  }

  setNightMode() {
    this.log.info("[%s] Setting night mode", this.name);
    this.stopActiveEffect();

    this.send(this.commands[this.type].off(this.zone));
    // Ensure we're pausing for 100ms between these commands as per the spec
    this.pause(100);
    this.send(this.commands[this.type].nightMode(this.zone));

    // Manually clear last bulb sent so that "on" is sent when we next interact with this bulb
    this.bus.lastSent = "";
  }

  setBrightness(value) {
    if (value <= 5 && this.type !== "rgb") {
      // If setting brightness to 5 or lower, instead set night mode for bulbs that support it
      this.setNightMode();
      this.state.On = true;
      return value;
    }

    this.ensureOn();
    this.log.info("[%s] Setting brightness to %s", this.name, value);

    // If bulb supports it, set the absolute brightness specified
    if (!["rgb", "white"].includes(this.type)) {
      if (this.usesZoneArgument()) {
        this.send(this.commands[this.type].brightness(this.zone, value));
      } else {
        this.send(this.commands[this.type].brightness(value));
      }
      return value;
    }

    // rgb and white bulbs only support brightness up and down
    if (this.type === "white" && value === 100) {
      // But the white bulbs do have a "maximum brightness" command
      this.send(this.commands[this.type].maxBright(this.zone));
      return value;
    }

    // Send the number of brightness up/down commands required to get from the value HomeKit
    // last knew about to the target value (there are 10 steps of brightness)
    const currentLevel = this.state.Brightness;
    const diff = value - currentLevel;
    const direction = Math.sign(diff);
    let steps = Math.round(Math.abs(diff) / 10);

    if (direction === 0 || steps === 0) {
      this.log.info("[%s] Brightness change not large enough to move to next step for bulb", this.name);
      // Don't change the internal value since we didn't make any change
      return currentLevel;
    }

    this.log.debug("[%s] Setting brightness to internal value %d (%d steps away)", this.name, Math.round(currentLevel / 10), steps);

    for (; steps > 0; steps--) {
      if (direction === 1) {
        this.send(this.commands[this.type].brightUp(this.zone));
        this.log.debug("[%s] Sending brightness up command", this.name);
      } else {
        this.send(this.commands[this.type].brightDown(this.zone));
        this.log.debug("[%s] Sending brightness down command", this.name);
      }
    }

    return value;
  }

  setHue(value) {
    this.stopActiveEffect();
    this.ensureOn();
    this.log.info("[%s] Setting hue to %s", this.name, value);

    this.swapBrightnessValues(true);

    const color = MilightHelper.hsvToMilightColor([value, 0, 0]);
    if (this.usesZoneArgument()) {
      this.send(this.commands[this.type].hue(this.zone, color, true));
    } else {
      this.send(this.commands[this.type].hue(color, true));
    }

    return value;
  }

  setSaturation(value) {
    if (!["rgbw", "bridge", "fullColor", "fullColor8Zone"].includes(this.type)) {
      this.log.info("[%s] Setting saturation to %s (NOTE: No impact on %s bulbs)", this.name, value, this.type);
      return value;
    }

    if (value === 0) {
      this.stopActiveEffect();
      this.ensureOn();
      this.log.info("[%s] Saturation set to 0, setting bulb to white", this.name);

      this.swapBrightnessValues(false);

      if (FULL_COLOR_TYPES.includes(this.type)) {
        // fullColor: go back to the last stored colour temperature, unless HomeKit also
        // changed it in this update (the colour temperature step then sends it anyway)
        if (this.charValue("ColorTemperature") === this.state.ColorTemperature) {
          this.setColorTemperature(this.charValue("ColorTemperature"));
        }
      } else {
        // rgbw or bridge: just set to white mode
        this.send(this.commands[this.type].whiteMode(this.zone));
      }
    } else if (FULL_COLOR_TYPES.includes(this.type)) {
      this.ensureOn();
      this.log.info("[%s] Setting saturation to %s", this.name, value);
      this.send(this.commands[this.type].saturation(this.zone, value, true));
    } else {
      if (this.charValue("Hue") !== this.state.Hue) {
        // The hue step of this same update switches the bulb to colour mode
        this.log.debug("[%s] Saturation set to %d, colour mode follows with the new hue", this.name, value);
      } else {
        this.log.info("[%s] Saturation set to non-zero value %d, setting %s bulb back to colour mode", this.name, value, this.type);
        this.setHue(this.charValue("Hue"));
      }
    }

    return value;
  }

  setColorTemperature(value) {
    if (FULL_COLOR_TYPES.includes(this.type)) {
      this.ensureOn();
      this.log.info("[%s] Setting color temperature to %sK", this.name, Math.round(1000000 / value));

      // There are only 100 steps of color temperature for fullColor bulbs, so convert from mired to 0-100
      const milightValue = this.mkToMilight(value, 100);

      this.swapBrightnessValues(false);

      this.log.debug("[%s] Setting bulb color temperature to internal value %s", this.name, milightValue);
      this.send(this.commands[this.type].whiteTemperature(this.zone, milightValue));
      return value;
    }

    if (this.type === "white") {
      this.ensureOn();

      // White bulbs don't support setting an absolute colour temp, so figure out how many steps to take
      const currentLevel = this.state.ColorTemperature;
      let steps = this.mkToMilight(currentLevel, 10) - this.mkToMilight(value, 10);
      const direction = Math.sign(steps);
      steps = Math.abs(steps);

      if (direction === 0 || steps === 0) {
        this.log.info("[%s] Change not large enough to move to next step for bulb", this.name);
        // Don't change the internal value since we didn't make any change
        return currentLevel;
      }

      this.log.info("[%s] Setting color temperature to %sK", this.name, Math.round(1000000 / value));
      this.log.debug("[%s] Setting bulb color temperature to internal value %d (%d steps away)", this.name, this.mkToMilight(value, 10), steps);

      for (; steps > 0; steps--) {
        if (direction === -1) {
          this.send(this.commands[this.type].cooler(this.zone));
          this.log.debug("[%s] Sending bulb cooler command", this.name);
        } else {
          this.send(this.commands[this.type].warmer(this.zone));
          this.log.debug("[%s] Sending bulb warmer command", this.name);
        }
      }
    }

    return value;
  }

  // ---------------------------------------------------------------- effects

  stopActiveEffect() {
    if (this.activeEffect) {
      this.activeEffect.setSwitch(false);
      this.activeEffect = null;
    }
  }

  startEffect(effect) {
    if (this.activeEffect && this.activeEffect !== effect) {
      this.activeEffect.setSwitch(false);
    }
    this.activeEffect = effect;

    this.log.info("[%s] Starting effect '%s' (mode %d)", this.name, effect.name, effect.mode);

    // "Next effect" targets the bulb that was addressed last, so make sure that's this one.
    // Going through white mode first gives the effect counter a known starting point.
    this.ensureOn();
    this.send(this.commands.rgbw.whiteMode(this.zone));
    for (let i = 0; i < effect.mode; i++) {
      this.send(this.commands.rgbw.effectModeNext());
    }
  }

  stopEffect(effect) {
    if (this.activeEffect !== effect) {
      return;
    }

    this.log.info("[%s] Stopping effect '%s'", this.name, effect.name);
    this.activeEffect = null;
    this.brightnessRequested = false;

    // Go back to the colour or white the bulb had in HomeKit
    if (this.charValue("Saturation") > 0) {
      this.state.Hue = this.setHue(this.charValue("Hue"));
    } else {
      this.ensureOn();
      this.swapBrightnessValues(false);
      this.send(this.commands.rgbw.whiteMode(this.zone));
    }
  }

  mkToMilight(mk, scale) {
    return Math.max(0, Math.abs(Math.round(Math.abs(mk - CT_MIN) / ((CT_MAX - CT_MIN) / scale)) - scale));
  }

  // White and colour mode have separate brightness values on the bulb, so remember both
  swapBrightnessValues(colorMode) {
    if (this.state.colorMode === colorMode) {
      return;
    }

    // Remember what the bulb currently has for the mode we're leaving
    if (this.state.colorMode) {
      this.state.colorBrightness = this.state.Brightness;
    } else {
      this.state.whiteBrightness = this.state.Brightness;
    }

    this.state.colorMode = colorMode;

    // If HomeKit asked for a new brightness in this same update, that wins; otherwise
    // restore the brightness last used in the mode we're switching in to
    const target = this.brightnessRequested
      ? this.charValue("Brightness")
      : (colorMode ? this.state.colorBrightness : this.state.whiteBrightness);

    this.service.updateCharacteristic(hap.Characteristic.Brightness, target);
  }
}

class MiLightEffectAccessory {
  constructor(platform, bulb, name, mode) {
    this.log = platform.log;
    this.platformName = platform.config.name || PLATFORM_NAME;
    this.bulb = bulb;
    this.name = name;
    this.mode = mode;

    const { Service, Characteristic } = hap;

    this.informationService = new Service.AccessoryInformation();
    this.informationService
      .setCharacteristic(Characteristic.Manufacturer, this.platformName)
      .setCharacteristic(Characteristic.Model, "Effect")
      .setCharacteristic(Characteristic.SerialNumber, `${bulb.bus.host || "broadcast"}-${bulb.type}-${bulb.zone}-effect-${mode}`);

    this.service = new Service.Switch(this.name);
    this.service.getCharacteristic(Characteristic.On)
      .onSet((value) => {
        if (value) {
          this.bulb.startEffect(this);
        } else {
          this.bulb.stopEffect(this);
        }
      });
  }

  setSwitch(on) {
    this.service.updateCharacteristic(hap.Characteristic.On, on);
  }

  getServices() {
    return [this.informationService, this.service];
  }

  identify() {
    this.log.info("[%s] Identify requested!", this.name);
  }
}
