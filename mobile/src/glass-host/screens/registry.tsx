import React from "react"
import {Home} from "./Home"
import {MyExperiences} from "./experiences/MyExperiences"
import {ExperiencePage} from "./experiences/ExperiencePage"
import {AssistantExperiencePage} from "./experiences/AssistantExperience"
import {Permissions} from "./experiences/Permissions"
import {PermissionEdit} from "./experiences/PermissionEdit"
import {Market} from "./market/Market"
import {MarketExperience} from "./market/MarketExperience"
import {Story} from "./market/Story"
import {Developer} from "./market/Developer"
import {Assets} from "./assets/Assets"
import {CameraRoll} from "./assets/CameraRoll"
import {Reader} from "./assets/Reader"
import {TaskDetail} from "./assets/TaskDetail"
import {Apps} from "./apps/Apps"
import {AppPage} from "./apps/AppPage"
import {AppFull} from "./apps/AppFull"
import {Account} from "./settings/Account"
import {Privacy} from "./settings/Privacy"
import {DevicePage} from "./settings/DevicePage"
import {DeviceSettings} from "./settings/Settings"
import {Interrupt} from "./settings/Interrupt"
import {AssistantVoice} from "./settings/AssistantVoice"
import {Firmware} from "./settings/Firmware"
import {DeveloperTools, LegacyPage} from "./settings/DeveloperTools"
import {RealtimeWorkbench} from "./settings/RealtimeWorkbench"
import {Help} from "./settings/Help"
import {About} from "./settings/About"
import {PrivacyPolicy} from "./settings/PrivacyPolicy"
import {Gateway} from "./settings/Gateway"
import {InstallLink} from "./settings/InstallLink"
import type {HubRoute} from "./routes"

/** One page per route. Each page receives its route (with params). */
export function renderRoute(route: HubRoute): React.ReactNode {
  switch (route.name) {
    case "home":
      return <Home />
    case "my-experiences":
      return <MyExperiences route={route} />
    case "experience":
      return <ExperiencePage route={route} />
    case "assistant-experience":
      return <AssistantExperiencePage route={route} />
    case "permissions":
      return <Permissions route={route} />
    case "permission":
      return <PermissionEdit route={route} />
    case "market":
      return <Market route={route} />
    case "market-experience":
      return <MarketExperience route={route} />
    case "story":
      return <Story route={route} />
    case "developer":
      return <Developer route={route} />
    case "assets":
      return <Assets route={route} />
    case "camera-roll":
      return <CameraRoll route={route} />
    case "reader":
      return <Reader route={route} />
    case "task":
      return <TaskDetail route={route} />
    case "apps":
      return <Apps route={route} />
    case "app":
      return <AppPage route={route} />
    case "app-full":
      return <AppFull route={route} />
    case "account":
      return <Account route={route} />
    case "privacy":
      return <Privacy route={route} />
    case "device":
      return <DevicePage route={route} />
    case "device-settings":
      return <DeviceSettings section={route.section} />
    case "interrupt":
      return <Interrupt route={route} />
    case "assistant-voice":
      return <AssistantVoice route={route} />
    case "firmware":
      return <Firmware route={route} />
    case "developer-tools":
      return <DeveloperTools />
    case "realtime-workbench":
      return <RealtimeWorkbench />
    case "legacy":
      return <LegacyPage />
    case "help":
      return <Help />
    case "about":
      return <About />
    case "privacy-policy":
      return <PrivacyPolicy />
    case "gateway":
      return <Gateway />
    case "install-link":
      return <InstallLink route={route} />
  }
}
