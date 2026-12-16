/**
 * PSN endpoints used by PSN Pulse. All are READ-ONLY GETs.
 * Sources: achievements-app/psn-api v2.18.x (src/user, src/trophy) and
 * PSNAWP 3.1.0 (psnawp_api/utils/endpoints.py). None are officially documented by Sony.
 */
export const PSN_HOSTS = {
  userProfileV1: "https://m.np.playstation.com/api/userProfile/v1/internal/users",
  userProfileV2: "https://m.np.playstation.com/api/userProfile/v2/internal/users",
  gamingLounge: "https://m.np.playstation.com/api/gamingLoungeGroups/v1",
  trophy: "https://m.np.playstation.com/api/trophy/v1",
  gameList: "https://m.np.playstation.com/api/gamelist/v2",
  dms: "https://dms.api.playstation.com/api",
} as const;

const q = (params: Record<string, string | number>) =>
  new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v)])).toString();

export const psnEndpoints = {
  /** psn-api getAccountDevices / PSNAWP my_account. */
  myAccount: () => `${PSN_HOSTS.dms}/v1/devices/accounts/me`,

  /** psn-api getUserFriendsAccountIds / PSNAWP friends_list. */
  friends: (limit = 1000, offset = 0) =>
    `${PSN_HOSTS.userProfileV1}/me/friends?${q({ limit, offset })}`,

  /** psn-api getUserFriendsRequests / PSNAWP friends_request. */
  receivedFriendRequests: () => `${PSN_HOSTS.userProfileV1}/me/friends/receivedRequests`,

  /** PSNAWP available_to_play ("notify when available" subscriptions). */
  availableToPlay: () => `${PSN_HOSTS.userProfileV1}/me/friends/subscribing/availableToPlay`,

  /** psn-api getProfileFromAccountId. One request per account. */
  profile: (accountId: string) =>
    `${PSN_HOSTS.userProfileV1}/${encodeURIComponent(accountId)}/profiles`,

  /** psn-api getBasicPresence (single user). */
  basicPresence: (accountId: string) =>
    `${PSN_HOSTS.userProfileV1}/${encodeURIComponent(accountId)}/basicPresences?type=primary`,

  /** PSNAWP Client.get_presences (batch, comma-separated accountIds). */
  basicPresencesBatch: (accountIds: readonly string[]) =>
    `${PSN_HOSTS.userProfileV2}/basicPresences?${q({
      type: "primary",
      accountIds: accountIds.join(","),
      platforms: "PS4,PS5,MOBILE_APP,PSPC",
      withOwnGameTitleInfo: "true",
    })}`,

  /** PSNAWP Client.get_groups (message threads). */
  groups: (limit = 20, offset = 0) =>
    `${PSN_HOSTS.gamingLounge}/members/me/groups?${q({
      includeFields:
        "groupName,groupIcon,members,mainThread,joinedTimestamp,modifiedTimestamp,isFavorite,existsNewArrival,notificationSetting",
      limit,
      offset,
    })}`,

  /** PSNAWP Group.get_conversation. */
  groupMessages: (groupId: string, limit = 20) =>
    `${PSN_HOSTS.gamingLounge}/members/me/groups/${encodeURIComponent(groupId)}/threads/${encodeURIComponent(groupId)}/messages?${q({ limit })}`,

  /** psn-api getUserTitles (trophy titles, most recently updated first). */
  trophyTitles: (accountId = "me", limit = 20, offset = 0) =>
    `${PSN_HOSTS.trophy}/users/${encodeURIComponent(accountId)}/trophyTitles?${q({ limit, offset })}`,

  /** psn-api getUserTrophyProfileSummary. */
  trophySummary: (accountId = "me") =>
    `${PSN_HOSTS.trophy}/users/${encodeURIComponent(accountId)}/trophySummary`,

  /** psn-api getUserTrophiesEarnedForTitle. */
  trophiesEarnedForTitle: (
    npCommunicationId: string,
    npServiceName: "trophy" | "trophy2",
    accountId = "me",
    trophyGroupId = "all",
  ) =>
    `${PSN_HOSTS.trophy}/users/${encodeURIComponent(accountId)}/npCommunicationIds/${encodeURIComponent(npCommunicationId)}/trophyGroups/${encodeURIComponent(trophyGroupId)}/trophies?${q({ npServiceName })}`,

  /** psn-api getTitleTrophies (trophy names/descriptions). */
  titleTrophies: (
    npCommunicationId: string,
    npServiceName: "trophy" | "trophy2",
    trophyGroupId = "all",
  ) =>
    `${PSN_HOSTS.trophy}/npCommunicationIds/${encodeURIComponent(npCommunicationId)}/trophyGroups/${encodeURIComponent(trophyGroupId)}/trophies?${q({ npServiceName })}`,

  /** psn-api getUserPlayedGames / PSNAWP user_game_data. */
  playedGames: (accountId = "me", limit = 20) =>
    `${PSN_HOSTS.gameList}/users/${encodeURIComponent(accountId)}/titles?${q({ limit })}`,
} as const;
