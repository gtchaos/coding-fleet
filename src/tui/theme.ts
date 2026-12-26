import {backgroundAnsi,foregroundAnsi,getTerminalColorMode,mixColors,rgbColor,type RgbColor,type TerminalColors} from '@earendil-works/pi-tui'

// The dashboard's colours, named by what they mean. Hues are the terminal's own sixteen, so the person's theme
// decides how they look. Each style closes only what it opened, so one can sit inside another.
const sgr=(on:number,off:number)=>(text:string)=>'NO_COLOR' in process.env?text:'\x1b['+on+'m'+text+'\x1b['+off+'m'
export const roles={
  strong:sgr(1,22),muted:sgr(2,22),accent:sgr(36,39),ok:sgr(32,39),bad:sgr(31,39),warn:sgr(33,39),
  selected:sgr(7,27),italic:sgr(3,23),underline:sgr(4,24),struck:sgr(9,29)}
export type Role=keyof typeof roles
export const paint=(text:string,role:Role)=>roles[role](text)

// A surface is a shade of the terminal's background, and only the terminal knows what that is. Until it has
// said, and on a terminal that never does, a surface is left as it is.
const rgb=({r,g,b}:RgbColor)=>rgbColor(r,g,b)
let shade='', inactive=''
/** Take the colours the terminal reports for its theme. */
export function adopt({foreground,background}:TerminalColors) {
  // A step from the background toward the text reads the same on a light theme and a dark one.
  const tone=(amount:number)=>foreground && background && !('NO_COLOR' in process.env)
    ?backgroundAnsi(mixColors(rgb(background),rgb(foreground),amount,'srgb'),getTerminalColorMode()):''
  shade=tone(0.12)
  inactive=tone(0.055)
}
/** Set a whole line on the shaded surface. */
export const surface=(line:string)=>shade?shade+line+'\x1b[49m':line

export const subdued=(line:string)=>inactive?inactive+line+'\x1b[49m':line

// Keep both sides of the selection legible regardless of the terminal's default background.
export function selectedCommand(label:string,description:string,padding:string) {
  if ('NO_COLOR' in process.env) return label+description+padding
  const mode=getTerminalColorMode()
  return backgroundAnsi(rgbColor(114,169,242),mode)+foregroundAnsi(rgbColor(6,17,35),mode)+
    roles.strong(label)+description+padding+'\x1b[39;49m'
}
