type Grid = boolean[][];

export function weekParity(weekStart: string, anchor: Date) {
  const week = new Date(`${weekStart}T00:00:00.000Z`);
  return ((Math.floor((week.getTime() - anchor.getTime()) / 604800000) % 2) + 2) % 2;
}

export type ScheduleGroup = {
  id: string;
  name: string;
  color: string;
  participantIds: string[];
  grid: Grid;
};

export function groupScheduleSlots(
  users: { id: string; username: string; grid: Grid }[],
  groups: ScheduleGroup[],
  selectedGroupId: string
) {
  return Array.from({ length: 672 }, (_, index) => {
    const day = Math.floor(index / 96), slot = index % 96;
    const scheduledGroups = groups
      .filter(group => group.grid[day][slot])
      .map(group => ({
        id: group.id,
        name: group.name,
        color: group.color,
        players: users.filter(user => group.participantIds.includes(user.id)).map(user => user.username)
      }))
      .filter(group => group.players.length > 0);
    const groupOnly = scheduledGroups.some(group => group.id === selectedGroupId);
    const reserved = (user: { username: string }) => scheduledGroups.some(group => group.id !== selectedGroupId && group.players.includes(user.username));
    const unavailable = users.filter(user => reserved(user) || (!groupOnly && !user.grid[day][slot])).map(user => user.username);
    // also during a session of this group itself, so that a planned session says who cannot come after all
    const cannot = users.filter(user => reserved(user) || !user.grid[day][slot]).map(user => user.username);
    const status = unavailable.length === 0 ? "green" : unavailable.length === 1 ? "yellow" : "red";
    return { day, slot, status, unavailable, cannot, groupOnly, scheduledGroups };
  });
}
