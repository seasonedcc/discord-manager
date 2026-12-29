import { fromSuccess, isContextError, isInputError } from 'composable-functions'
import { digestMessageLimit } from '~/business/digests.common'
import { catchUpSince, listMentions } from '~/business/digests.server'
import { db } from '~/db/db.server'
import { newId } from '~/framework/db.server'
import {
  createChannel,
  createGatewayIdentification,
  createGuild,
  createMember,
  createMessage,
  createMessageReaction,
  createMessageReactionRemoval,
  ownerContext,
  snowflake,
} from '~/test/fixtures'
import { describe, expect, it } from '~/test/prelude'

describe('catchUpSince', () => {
  it('returns every message at or after the cutoff, oldest first', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })

    await createMessage({
      channelId: channel.id,
      discordCreatedAt: '2099-01-01T00:00:00.000Z',
    })
    const atCutoff = await createMessage({
      channelId: channel.id,
      discordCreatedAt: '2099-01-02T00:00:00.000Z',
    })
    const afterCutoff = await createMessage({
      channelId: channel.id,
      discordCreatedAt: '2099-01-03T00:00:00.000Z',
    })

    const digest = await fromSuccess(catchUpSince)(
      { since: '2099-01-02T00:00:00.000Z' },
      await ownerContext({ guildId: guild.id })
    )

    expect(digest.messages.map(({ messageId }) => messageId)).toEqual([
      atCutoff.id,
      afterCutoff.id,
    ])
    expect(digest.truncated).toBe(false)
  })

  it('names a channel Discord has hidden the way it was last called', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id, name: 'roadmap' })
    const message = await createMessage({ channelId: channel.id })

    await db()
      .insertInto('channelDetailRevisions')
      .values({
        channelId: channel.id,
        createdAt: '2099-01-01T00:00:00.000Z',
        id: newId(),
        isThread: 0,
        name: '___hidden___',
      })
      .execute()

    const { messages } = await fromSuccess(catchUpSince)(
      { since: '2015-01-01T00:00:00.000Z' },
      await ownerContext({ guildId: guild.id })
    )

    expect(messages).toMatchObject([
      { channelName: 'roadmap', messageId: message.id },
    ])
  })

  it('reads the author, the channel, the newest content, and a jump link', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id, name: 'product' })
    const member = await createMember({ displayName: 'Ada Lovelace' })
    const message = await createMessage({
      channelId: channel.id,
      authorMemberId: member.id,
      content: 'as first ingested',
      discordCreatedAt: '2099-02-01T00:00:00.000Z',
    })

    await db()
      .insertInto('messageRevisions')
      .values({
        id: newId(),
        messageId: message.id,
        content: 'after the edit',
        createdAt: '2099-02-02T00:00:00.000Z',
      })
      .execute()

    const digest = await fromSuccess(catchUpSince)(
      { since: '2099-02-01T00:00:00.000Z' },
      await ownerContext({ guildId: guild.id })
    )

    expect(digest.messages).toEqual([
      {
        messageId: message.id,
        discordMessageId: message.discordMessageId,
        discordCreatedAt: '2099-02-01T00:00:00.000Z',
        channelId: channel.id,
        discordChannelId: channel.discordChannelId,
        channelName: 'product',
        authorDisplayName: 'Ada Lovelace',
        content: 'after the edit',
        attachments: [],
        embeds: [],
        jumpUrl: `https://discord.com/channels/${guild.discordGuildId}/${channel.discordChannelId}/${message.discordMessageId}`,
        reactions: [],
        repliedTo: null,
      },
    ])
  })

  it('reads the revision recorded last when two share an instant', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })
    const message = await createMessage({
      channelId: channel.id,
      discordCreatedAt: '2099-02-03T00:00:00.000Z',
    })
    const sameInstant = '2099-02-03T00:00:01.000Z'

    await db()
      .insertInto('messageRevisions')
      .values([
        {
          id: newId(),
          messageId: message.id,
          content: 'recorded first',
          createdAt: sameInstant,
        },
        {
          id: newId(),
          messageId: message.id,
          content: 'recorded last',
          createdAt: sameInstant,
        },
      ])
      .execute()

    const digest = await fromSuccess(catchUpSince)(
      { since: '2099-02-03T00:00:00.000Z' },
      await ownerContext({ guildId: guild.id })
    )

    expect(digest.messages.map(({ content }) => content)).toEqual([
      'recorded last',
    ])
  })

  it('names the channel by the detail revision recorded last when two share an instant', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })
    const sameInstant = '2099-02-04T00:00:01.000Z'

    await db()
      .insertInto('channelDetailRevisions')
      .values([
        {
          id: newId(),
          channelId: channel.id,
          name: 'renamed first',
          isThread: 0,
          createdAt: sameInstant,
        },
        {
          id: newId(),
          channelId: channel.id,
          name: 'renamed last',
          isThread: 0,
          createdAt: sameInstant,
        },
      ])
      .execute()
    await createMessage({
      channelId: channel.id,
      discordCreatedAt: '2099-02-04T00:00:00.000Z',
    })

    const digest = await fromSuccess(catchUpSince)(
      { since: '2099-02-04T00:00:00.000Z' },
      await ownerContext({ guildId: guild.id })
    )

    expect(digest.messages.map(({ channelName }) => channelName)).toEqual([
      'renamed last',
    ])
  })

  it('names the author by the detail revision recorded last when two share an instant', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })
    const member = await createMember()
    const sameInstant = '2099-02-05T00:00:01.000Z'

    await db()
      .insertInto('memberDetailRevisions')
      .values([
        {
          id: newId(),
          memberId: member.id,
          username: 'ada',
          displayName: 'Renamed first',
          createdAt: sameInstant,
        },
        {
          id: newId(),
          memberId: member.id,
          username: 'ada',
          displayName: 'Renamed last',
          createdAt: sameInstant,
        },
      ])
      .execute()
    await createMessage({
      channelId: channel.id,
      authorMemberId: member.id,
      discordCreatedAt: '2099-02-05T00:00:00.000Z',
    })

    const digest = await fromSuccess(catchUpSince)(
      { since: '2099-02-05T00:00:00.000Z' },
      await ownerContext({ guildId: guild.id })
    )

    expect(
      digest.messages.map(({ authorDisplayName }) => authorDisplayName)
    ).toEqual(['Renamed last'])
  })

  it('reads what an alert message says in its embeds and attachments', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })
    const message = await createMessage({
      attachments: [
        {
          filename: 'error-budget.png',
          size: 18422,
          url: 'https://cdn.example.test/error-budget.png',
        },
      ],
      channelId: channel.id,
      content: '',
      discordCreatedAt: '2099-06-01T00:00:00.000Z',
      embeds: [
        'Uptime watch\nCheckout is down',
        'Follow-up: the error budget is spent',
      ],
    })

    const digest = await fromSuccess(catchUpSince)(
      { since: '2099-06-01T00:00:00.000Z' },
      await ownerContext({ guildId: guild.id })
    )
    const alert = digest.messages.find(
      ({ messageId }) => messageId === message.id
    )

    expect(alert?.content).toBe('')
    expect(alert?.embeds).toEqual([
      'Uptime watch\nCheckout is down',
      'Follow-up: the error budget is spent',
    ])
    expect(alert?.attachments).toEqual([
      {
        filename: 'error-budget.png',
        size: 18422,
        url: 'https://cdn.example.test/error-budget.png',
      },
    ])
  })

  it('counts the reactions still standing on a message and flags the owner among them', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })
    const context = await ownerContext({ guildId: guild.id })
    const message = await createMessage({
      channelId: channel.id,
      discordCreatedAt: '2099-06-05T00:00:00.000Z',
    })

    await createMessageReaction({
      emoji: '👍',
      messageId: message.id,
      reactedAt: '2099-06-05T00:00:01.000Z',
      reactorDiscordUserId: context.owner.discordUserId,
    })
    await createMessageReaction({
      emoji: '👍',
      messageId: message.id,
      reactedAt: '2099-06-05T00:00:02.000Z',
    })
    await createMessageReaction({
      emoji: '🎉',
      messageId: message.id,
      reactedAt: '2099-06-05T00:00:03.000Z',
    })

    const digest = await fromSuccess(catchUpSince)(
      { since: '2099-06-05T00:00:00.000Z' },
      context
    )
    const reacted = digest.messages.find(
      ({ messageId }) => messageId === message.id
    )

    expect(reacted?.reactions).toEqual([
      { emoji: '👍', count: 2, ownerReacted: true },
      { emoji: '🎉', count: 1, ownerReacted: false },
    ])
  })

  it('leaves out a reaction the reactor took back, and counts it again when they react anew', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })
    const context = await ownerContext({ guildId: guild.id })
    const undone = await createMessage({
      channelId: channel.id,
      discordCreatedAt: '2099-06-06T00:00:00.000Z',
    })
    const redone = await createMessage({
      channelId: channel.id,
      discordCreatedAt: '2099-06-06T00:00:00.000Z',
    })
    const fickle = snowflake()

    await createMessageReaction({
      emoji: '👀',
      messageId: undone.id,
      reactedAt: '2099-06-06T00:00:01.000Z',
      reactorDiscordUserId: fickle,
    })
    await createMessageReactionRemoval({
      emoji: '👀',
      messageId: undone.id,
      reactedAt: '2099-06-06T00:00:02.000Z',
      reactorDiscordUserId: fickle,
    })

    await createMessageReaction({
      emoji: '👀',
      messageId: redone.id,
      reactedAt: '2099-06-06T00:00:01.000Z',
      reactorDiscordUserId: fickle,
    })
    await createMessageReactionRemoval({
      emoji: '👀',
      messageId: redone.id,
      reactedAt: '2099-06-06T00:00:02.000Z',
      reactorDiscordUserId: fickle,
    })
    await createMessageReaction({
      emoji: '👀',
      messageId: redone.id,
      reactedAt: '2099-06-06T00:00:03.000Z',
      reactorDiscordUserId: fickle,
    })

    const digest = await fromSuccess(catchUpSince)(
      { since: '2099-06-06T00:00:00.000Z' },
      context
    )

    expect(
      digest.messages.find(({ messageId }) => messageId === undone.id)
        ?.reactions
    ).toEqual([])
    expect(
      digest.messages.find(({ messageId }) => messageId === redone.id)
        ?.reactions
    ).toEqual([{ emoji: '👀', count: 1, ownerReacted: false }])
  })

  it('lets the newer of two same-instant reaction events decide whether one stands', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })
    const context = await ownerContext({ guildId: guild.id })
    const message = await createMessage({
      channelId: channel.id,
      discordCreatedAt: '2099-06-07T00:00:00.000Z',
    })
    const reactor = snowflake()
    const sameInstant = '2099-06-07T00:00:01.000Z'

    await createMessageReactionRemoval({
      emoji: '🚀',
      messageId: message.id,
      reactedAt: sameInstant,
      reactorDiscordUserId: reactor,
    })
    await createMessageReaction({
      emoji: '🚀',
      messageId: message.id,
      reactedAt: sameInstant,
      reactorDiscordUserId: reactor,
    })

    const digest = await fromSuccess(catchUpSince)(
      { since: '2099-06-07T00:00:00.000Z' },
      context
    )

    expect(
      digest.messages.find(({ messageId }) => messageId === message.id)
        ?.reactions
    ).toEqual([{ emoji: '🚀', count: 1, ownerReacted: false }])
  })

  it('keeps an emoji where it first appeared once its earliest reactor takes it back', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })
    const context = await ownerContext({ guildId: guild.id })
    const message = await createMessage({
      channelId: channel.id,
      discordCreatedAt: '2099-06-08T00:00:00.000Z',
    })
    const earliest = snowflake()
    const staying = snowflake()

    await createMessageReaction({
      emoji: '👍',
      messageId: message.id,
      reactedAt: '2099-06-08T00:00:01.000Z',
      reactorDiscordUserId: earliest,
    })
    await createMessageReaction({
      emoji: '🎉',
      messageId: message.id,
      reactedAt: '2099-06-08T00:00:02.000Z',
    })
    await createMessageReaction({
      emoji: '👍',
      messageId: message.id,
      reactedAt: '2099-06-08T00:00:03.000Z',
      reactorDiscordUserId: staying,
    })
    await createMessageReactionRemoval({
      emoji: '👍',
      messageId: message.id,
      reactedAt: '2099-06-08T00:00:04.000Z',
      reactorDiscordUserId: earliest,
    })

    const digest = await fromSuccess(catchUpSince)(
      { since: '2099-06-08T00:00:00.000Z' },
      context
    )

    expect(
      digest.messages.find(({ messageId }) => messageId === message.id)
        ?.reactions
    ).toEqual([
      { emoji: '👍', count: 1, ownerReacted: false },
      { emoji: '🎉', count: 1, ownerReacted: false },
    ])
  })

  it('reads the embeds of the newest revision only', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })
    const message = await createMessage({
      channelId: channel.id,
      content: 'the first wording',
      discordCreatedAt: '2099-06-02T00:00:00.000Z',
      embeds: ['A preview nobody kept'],
    })

    const newerRevision = await db()
      .insertInto('messageRevisions')
      .values({
        content: 'the wording that stuck',
        createdAt: '2099-06-03T00:00:00.000Z',
        id: newId(),
        messageId: message.id,
      })
      .returning('id')
      .executeTakeFirstOrThrow()

    await db()
      .insertInto('messageRevisionEmbeds')
      .values({
        content: 'The preview that replaced it',
        id: newId(),
        messageRevisionId: newerRevision.id,
        position: 0,
      })
      .execute()

    const digest = await fromSuccess(catchUpSince)(
      { since: '2099-06-02T00:00:00.000Z' },
      await ownerContext({ guildId: guild.id })
    )
    const edited = digest.messages.find(
      ({ messageId }) => messageId === message.id
    )

    expect(edited?.embeds).toEqual(['The preview that replaced it'])
  })

  it('leaves out messages that were deleted upstream', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })
    const kept = await createMessage({
      channelId: channel.id,
      discordCreatedAt: '2099-03-01T00:00:00.000Z',
    })
    const deleted = await createMessage({
      channelId: channel.id,
      discordCreatedAt: '2099-03-02T00:00:00.000Z',
    })

    await db()
      .insertInto('messageDeletions')
      .values({ id: newId(), messageId: deleted.id })
      .execute()

    const digest = await fromSuccess(catchUpSince)(
      { since: '2099-03-01T00:00:00.000Z' },
      await ownerContext({ guildId: guild.id })
    )

    expect(digest.messages.map(({ messageId }) => messageId)).toEqual([kept.id])
  })

  it('narrows the digest to one channel when asked', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })
    const otherChannel = await createChannel({ guildId: guild.id })
    const wanted = await createMessage({
      channelId: channel.id,
      discordCreatedAt: '2099-04-01T00:00:00.000Z',
    })
    await createMessage({
      channelId: otherChannel.id,
      discordCreatedAt: '2099-04-01T00:00:00.000Z',
    })

    const digest = await fromSuccess(catchUpSince)(
      { since: '2099-04-01T00:00:00.000Z', channelId: channel.id },
      await ownerContext({ guildId: guild.id })
    )

    expect(digest.messages.map(({ messageId }) => messageId)).toEqual([
      wanted.id,
    ])
  })

  it('only reads messages from the configured server', async () => {
    const guild = await createGuild()
    const otherGuild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })
    const otherChannel = await createChannel({ guildId: otherGuild.id })
    const wanted = await createMessage({
      channelId: channel.id,
      discordCreatedAt: '2099-05-01T00:00:00.000Z',
    })
    await createMessage({
      channelId: otherChannel.id,
      discordCreatedAt: '2099-05-01T00:00:00.000Z',
    })

    const digest = await fromSuccess(catchUpSince)(
      { since: '2099-05-01T00:00:00.000Z' },
      await ownerContext({ guildId: guild.id })
    )

    expect(digest.messages.map(({ messageId }) => messageId)).toEqual([
      wanted.id,
    ])
  })

  it('fails when the requested channel was never ingested', async () => {
    const guild = await createGuild()

    const result = await catchUpSince(
      { since: '2099-01-01T00:00:00.000Z', channelId: newId() },
      await ownerContext({ guildId: guild.id })
    )

    expect(result.success).toBe(false)
    if (result.success) throw new Error('expected a failure')
    expect(isInputError(result.errors[0])).toBe(true)
    expect(result.errors[0].message).toBe(
      'No channel with that id has been ingested. List the channels to pick one.'
    )
  })

  it('fails when the requested channel belongs to another Discord server', async () => {
    const guild = await createGuild()
    const otherGuild = await createGuild()
    const otherChannel = await createChannel({ guildId: otherGuild.id })

    const result = await catchUpSince(
      { since: '2099-01-01T00:00:00.000Z', channelId: otherChannel.id },
      await ownerContext({ guildId: guild.id })
    )

    expect(result.success).toBe(false)
    if (result.success) throw new Error('expected a failure')
    expect(isInputError(result.errors[0])).toBe(true)
    expect(result.errors[0].message).toBe(
      'No channel with that id has been ingested. List the channels to pick one.'
    )
  })

  it('caps the digest and says it was truncated', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })
    const member = await createMember()
    const messageIds = Array.from({ length: digestMessageLimit + 1 }, () =>
      newId()
    )

    await db()
      .transaction()
      .execute(async (trx) => {
        await trx
          .insertInto('messages')
          .values(
            messageIds.map((id, index) => ({
              id,
              channelId: channel.id,
              authorMemberId: member.id,
              discordMessageId: snowflake(),
              discordCreatedAt: `2099-06-01T00:00:${String(index).padStart(2, '0')}.000Z`,
            }))
          )
          .execute()

        await trx
          .insertInto('messageRevisions')
          .values(
            messageIds.map((messageId) => ({
              id: newId(),
              messageId,
              content: 'one of many',
            }))
          )
          .execute()
      })

    const digest = await fromSuccess(catchUpSince)(
      { since: '2099-06-01T00:00:00.000Z' },
      await ownerContext({ guildId: guild.id })
    )

    expect(digest.messages).toHaveLength(digestMessageLimit)
    expect(digest.truncated).toBe(true)
  })

  it('says which message a reply answers, and where in the store to find it', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })
    const answered = await createMessage({
      channelId: channel.id,
      discordCreatedAt: '2099-03-01T00:00:00.000Z',
    })
    const answer = await createMessage({
      channelId: channel.id,
      discordCreatedAt: '2099-03-01T00:01:00.000Z',
      repliedTo: {
        discordChannelId: channel.discordChannelId,
        discordGuildId: guild.discordGuildId,
        discordMessageId: answered.discordMessageId,
      },
    })

    const digest = await fromSuccess(catchUpSince)(
      { since: '2099-03-01T00:00:00.000Z' },
      await ownerContext({ guildId: guild.id })
    )
    const rows = digest.messages.filter(({ messageId }) =>
      [answered.id, answer.id].includes(messageId)
    )

    expect(rows.map(({ repliedTo }) => repliedTo)).toEqual([
      null,
      {
        discordMessageId: answered.discordMessageId,
        jumpUrl: `https://discord.com/channels/${guild.discordGuildId}/${channel.discordChannelId}/${answered.discordMessageId}`,
        messageId: answered.id,
      },
    ])
  })

  it('still says which message a reply answers when that message was never ingested', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })
    const unseenDiscordChannelId = snowflake()
    const unseenDiscordMessageId = snowflake()
    const answer = await createMessage({
      channelId: channel.id,
      discordCreatedAt: '2099-03-02T00:00:00.000Z',
      repliedTo: {
        discordChannelId: unseenDiscordChannelId,
        discordGuildId: guild.discordGuildId,
        discordMessageId: unseenDiscordMessageId,
      },
    })

    const digest = await fromSuccess(catchUpSince)(
      { since: '2099-03-02T00:00:00.000Z' },
      await ownerContext({ guildId: guild.id })
    )
    const row = digest.messages.find(({ messageId }) => messageId === answer.id)

    expect(row?.repliedTo).toEqual({
      discordMessageId: unseenDiscordMessageId,
      jumpUrl: `https://discord.com/channels/${guild.discordGuildId}/${unseenDiscordChannelId}/${unseenDiscordMessageId}`,
      messageId: null,
    })
  })

  it('refuses a context that cannot read messages', async () => {
    const guild = await createGuild()
    const context = await ownerContext({ guildId: guild.id })

    const result = await catchUpSince(
      { since: '2099-01-01T00:00:00.000Z' },
      { ...context, canReadMessages: false }
    )

    expect(result.success).toBe(false)
    if (result.success) throw new Error('expected a failure')
    expect(isContextError(result.errors[0])).toBe(true)
  })
})

describe('listMentions', () => {
  it('keeps only the messages that name the owner', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })
    const context = await ownerContext({ guildId: guild.id })
    const plainMention = await createMessage({
      channelId: channel.id,
      content: `heads up <@${context.owner.discordUserId}> please review`,
      discordCreatedAt: '2099-07-01T00:00:00.000Z',
    })
    const nicknameMention = await createMessage({
      channelId: channel.id,
      content: `thanks <@!${context.owner.discordUserId}>`,
      discordCreatedAt: '2099-07-02T00:00:00.000Z',
    })
    await createMessage({
      channelId: channel.id,
      content: `hello <@${snowflake()}> somebody else`,
      discordCreatedAt: '2099-07-03T00:00:00.000Z',
    })

    const mentions = await fromSuccess(listMentions)(
      { since: '2099-07-01T00:00:00.000Z' },
      context
    )

    expect(mentions.messages.map(({ messageId }) => messageId)).toEqual([
      plainMention.id,
      nicknameMention.id,
    ])
    expect(mentions.truncated).toBe(false)
  })

  it('carries the reactions standing on a message that pinged the owner', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })
    const context = await ownerContext({ guildId: guild.id })
    const pinged = await createMessage({
      channelId: channel.id,
      content: `<@${context.owner.discordUserId}> can you take this?`,
      discordCreatedAt: '2099-11-01T00:00:00.000Z',
      mentionedDiscordUserIds: [context.owner.discordUserId],
    })

    await createMessageReaction({
      emoji: '👍',
      messageId: pinged.id,
      reactedAt: '2099-11-01T00:00:01.000Z',
      reactorDiscordUserId: context.owner.discordUserId,
    })
    await createMessageReaction({
      emoji: '👀',
      messageId: pinged.id,
      reactedAt: '2099-11-01T00:00:02.000Z',
    })

    const mentions = await fromSuccess(listMentions)(
      { since: '2099-11-01T00:00:00.000Z' },
      context
    )

    expect(
      mentions.messages.find(({ messageId }) => messageId === pinged.id)
        ?.reactions
    ).toEqual([
      { emoji: '👍', count: 1, ownerReacted: true },
      { emoji: '👀', count: 1, ownerReacted: false },
    ])
  })

  it('keeps a reply Discord says pinged the owner even when its text names nobody', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })
    const context = await ownerContext({ guildId: guild.id })
    const replyPing = await createMessage({
      channelId: channel.id,
      content: 'on it — shipping this afternoon',
      discordCreatedAt: '2099-10-01T00:00:00.000Z',
      mentionedDiscordUserIds: [context.owner.discordUserId],
    })

    const mentions = await fromSuccess(listMentions)(
      { since: '2099-10-01T00:00:00.000Z' },
      context
    )

    expect(mentions.messages.map(({ messageId }) => messageId)).toEqual([
      replyPing.id,
    ])
  })

  it('leaves out a reply whose sender suppressed the ping', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })
    const context = await ownerContext({ guildId: guild.id })

    await createMessage({
      channelId: channel.id,
      content: 'on it — shipping this afternoon',
      discordCreatedAt: '2099-10-02T00:00:00.000Z',
      mentionedDiscordUserIds: [],
    })

    const mentions = await fromSuccess(listMentions)(
      { since: '2099-10-02T00:00:00.000Z' },
      context
    )

    expect(mentions.messages).toHaveLength(0)
  })

  it('answers once for a message both its mentions and its text name the owner', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })
    const context = await ownerContext({ guildId: guild.id })
    const bothWays = await createMessage({
      channelId: channel.id,
      content: `<@${context.owner.discordUserId}> can you take this?`,
      discordCreatedAt: '2099-10-03T00:00:00.000Z',
      mentionedDiscordUserIds: [context.owner.discordUserId],
    })

    const mentions = await fromSuccess(listMentions)(
      { since: '2099-10-03T00:00:00.000Z' },
      context
    )

    expect(mentions.messages.map(({ messageId }) => messageId)).toEqual([
      bothWays.id,
    ])
  })

  it('drops a reply Discord says pinged the owner once the message is deleted', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })
    const context = await ownerContext({ guildId: guild.id })
    const replyPing = await createMessage({
      channelId: channel.id,
      content: 'on it',
      discordCreatedAt: '2099-10-04T00:00:00.000Z',
      mentionedDiscordUserIds: [context.owner.discordUserId],
    })

    await db()
      .insertInto('messageDeletions')
      .values({ id: newId(), messageId: replyPing.id })
      .execute()

    const mentions = await fromSuccess(listMentions)(
      { since: '2099-10-04T00:00:00.000Z' },
      context
    )

    expect(mentions.messages).toHaveLength(0)
  })

  it('forgets a ping once an edit took it out of the mention set', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })
    const context = await ownerContext({ guildId: guild.id })
    const message = await createMessage({
      channelId: channel.id,
      content: 'on it — shipping this afternoon',
      discordCreatedAt: '2099-10-05T00:00:00.000Z',
      mentionedDiscordUserIds: [context.owner.discordUserId],
    })

    await db()
      .insertInto('messageRevisions')
      .values({
        id: newId(),
        messageId: message.id,
        content: 'never mind, sorted it myself',
        createdAt: '2099-10-06T00:00:00.000Z',
      })
      .execute()

    const mentions = await fromSuccess(listMentions)(
      { since: '2099-10-05T00:00:00.000Z' },
      context
    )

    expect(mentions.messages).toHaveLength(0)
  })

  it('follows the newest revision when an edit adds the mention', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })
    const context = await ownerContext({ guildId: guild.id })
    const message = await createMessage({
      channelId: channel.id,
      content: 'nobody is named here',
      discordCreatedAt: '2099-08-01T00:00:00.000Z',
    })

    await db()
      .insertInto('messageRevisions')
      .values({
        id: newId(),
        messageId: message.id,
        content: `now it says <@${context.owner.discordUserId}>`,
        createdAt: '2099-08-02T00:00:00.000Z',
      })
      .execute()

    const mentions = await fromSuccess(listMentions)(
      { since: '2099-08-01T00:00:00.000Z' },
      context
    )

    expect(mentions.messages.map(({ messageId }) => messageId)).toEqual([
      message.id,
    ])
  })

  it('drops a mention once the message is deleted', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })
    const context = await ownerContext({ guildId: guild.id })
    const message = await createMessage({
      channelId: channel.id,
      content: `ping <@${context.owner.discordUserId}>`,
      discordCreatedAt: '2099-09-01T00:00:00.000Z',
    })

    await db()
      .insertInto('messageDeletions')
      .values({ id: newId(), messageId: message.id })
      .execute()

    const mentions = await fromSuccess(listMentions)(
      { since: '2099-09-01T00:00:00.000Z' },
      context
    )

    expect(mentions.messages).toHaveLength(0)
  })

  it('reads what a ping says in its embeds and attachments', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })
    const context = await ownerContext({ guildId: guild.id })
    const paged = await createMessage({
      attachments: [
        {
          filename: 'incident-timeline.pdf',
          size: 90210,
          url: 'https://cdn.example.test/incident-timeline.pdf',
        },
      ],
      channelId: channel.id,
      content: '',
      discordCreatedAt: '2099-11-01T00:00:00.000Z',
      embeds: [
        'Pager\nCheckout is down (https://status.example.test/incidents/412)',
      ],
      mentionedDiscordUserIds: [context.owner.discordUserId],
    })

    const mentions = await fromSuccess(listMentions)(
      { since: '2099-11-01T00:00:00.000Z' },
      context
    )

    expect(mentions.messages.map(({ messageId }) => messageId)).toEqual([
      paged.id,
    ])
    expect(mentions.messages[0].embeds).toEqual([
      'Pager\nCheckout is down (https://status.example.test/incidents/412)',
    ])
    expect(mentions.messages[0].attachments).toEqual([
      {
        filename: 'incident-timeline.pdf',
        size: 90210,
        url: 'https://cdn.example.test/incident-timeline.pdf',
      },
    ])
  })

  it('keeps a message that names the bot the owner sends through', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })
    const context = await ownerContext({ guildId: guild.id })
    const bot = await createGatewayIdentification({ guildId: guild.id })
    const named = await createMessage({
      channelId: channel.id,
      content: `<@${bot.botDiscordUserId}> can you repost that in #releases?`,
      discordCreatedAt: '2099-12-01T00:00:00.000Z',
    })

    const mentions = await fromSuccess(listMentions)(
      { since: '2099-12-01T00:00:00.000Z' },
      context
    )

    expect(mentions.messages.map(({ messageId }) => messageId)).toEqual([
      named.id,
    ])
  })

  it('keeps a reply Discord says pinged the bot even when its text names nobody', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })
    const context = await ownerContext({ guildId: guild.id })
    const bot = await createGatewayIdentification({ guildId: guild.id })
    const answer = await createMessage({
      channelId: channel.id,
      content: 'that worked, thank you',
      discordCreatedAt: '2099-12-02T00:00:00.000Z',
      mentionedDiscordUserIds: [bot.botDiscordUserId],
    })

    const mentions = await fromSuccess(listMentions)(
      { since: '2099-12-02T00:00:00.000Z' },
      context
    )

    expect(mentions.messages.map(({ messageId }) => messageId)).toEqual([
      answer.id,
    ])
  })

  it('leaves out a reply to the bot whose sender suppressed the ping', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })
    const context = await ownerContext({ guildId: guild.id })

    await createGatewayIdentification({ guildId: guild.id })
    await createMessage({
      channelId: channel.id,
      content: 'that worked, thank you',
      discordCreatedAt: '2099-12-03T00:00:00.000Z',
      mentionedDiscordUserIds: [],
    })

    const mentions = await fromSuccess(listMentions)(
      { since: '2099-12-03T00:00:00.000Z' },
      context
    )

    expect(mentions.messages).toHaveLength(0)
  })

  it('leaves out a message the bot posted naming the bot', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })
    const context = await ownerContext({ guildId: guild.id })
    const bot = await createGatewayIdentification({ guildId: guild.id })
    const botMember = await createMember({
      discordUserId: bot.botDiscordUserId,
    })

    await createMessage({
      authorMemberId: botMember.id,
      channelId: channel.id,
      content: `<@${bot.botDiscordUserId}> here is the summary you asked for`,
      discordCreatedAt: '2099-12-04T00:00:00.000Z',
      mentionedDiscordUserIds: [bot.botDiscordUserId],
    })

    const mentions = await fromSuccess(listMentions)(
      { since: '2099-12-04T00:00:00.000Z' },
      context
    )

    expect(mentions.messages).toHaveLength(0)
  })

  it('leaves out a message the owner posted naming the owner', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })
    const context = await ownerContext({ guildId: guild.id })
    const ownerMember = await createMember({
      discordUserId: context.owner.discordUserId,
    })

    await createMessage({
      authorMemberId: ownerMember.id,
      channelId: channel.id,
      content: `noting for myself <@${context.owner.discordUserId}>`,
      discordCreatedAt: '2099-12-05T00:00:00.000Z',
      mentionedDiscordUserIds: [context.owner.discordUserId],
    })

    const mentions = await fromSuccess(listMentions)(
      { since: '2099-12-05T00:00:00.000Z' },
      context
    )

    expect(mentions.messages).toHaveLength(0)
  })

  it('keeps a message the bot posted naming the owner', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })
    const context = await ownerContext({ guildId: guild.id })
    const bot = await createGatewayIdentification({ guildId: guild.id })
    const botMember = await createMember({
      discordUserId: bot.botDiscordUserId,
    })
    const relayed = await createMessage({
      authorMemberId: botMember.id,
      channelId: channel.id,
      content: `<@${context.owner.discordUserId}> the deploy finished`,
      discordCreatedAt: '2099-12-06T00:00:00.000Z',
      mentionedDiscordUserIds: [context.owner.discordUserId],
    })

    const mentions = await fromSuccess(listMentions)(
      { since: '2099-12-06T00:00:00.000Z' },
      context
    )

    expect(mentions.messages.map(({ messageId }) => messageId)).toEqual([
      relayed.id,
    ])
  })

  it('answers with the owner alone while no gateway has said which bot it is', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })
    const context = await ownerContext({ guildId: guild.id })
    const unidentifiedBot = snowflake()
    const pingedTheOwner = await createMessage({
      channelId: channel.id,
      content: `<@${context.owner.discordUserId}> can you take this?`,
      discordCreatedAt: '2099-12-07T00:00:00.000Z',
    })

    await createMessage({
      channelId: channel.id,
      content: `<@${unidentifiedBot}> can you repost that?`,
      discordCreatedAt: '2099-12-07T00:01:00.000Z',
      mentionedDiscordUserIds: [unidentifiedBot],
    })

    const mentions = await fromSuccess(listMentions)(
      { since: '2099-12-07T00:00:00.000Z' },
      context
    )

    expect(mentions.messages.map(({ messageId }) => messageId)).toEqual([
      pingedTheOwner.id,
    ])
  })

  it('follows the newest bot identity the gateway recorded', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })
    const context = await ownerContext({ guildId: guild.id })
    const retired = await createGatewayIdentification({
      guildId: guild.id,
      identifiedAt: '2099-12-08T00:00:00.000Z',
    })
    const current = await createGatewayIdentification({
      guildId: guild.id,
      identifiedAt: '2099-12-08T01:00:00.000Z',
    })

    await createMessage({
      channelId: channel.id,
      content: 'thanks, that helped',
      discordCreatedAt: '2099-12-09T00:00:00.000Z',
      mentionedDiscordUserIds: [retired.botDiscordUserId],
    })
    const answeredTheCurrentBot = await createMessage({
      channelId: channel.id,
      content: 'thanks, that helped',
      discordCreatedAt: '2099-12-09T00:01:00.000Z',
      mentionedDiscordUserIds: [current.botDiscordUserId],
    })

    const mentions = await fromSuccess(listMentions)(
      { since: '2099-12-09T00:00:00.000Z' },
      context
    )

    expect(mentions.messages.map(({ messageId }) => messageId)).toEqual([
      answeredTheCurrentBot.id,
    ])
  })

  it('follows the bot identity recorded last when two share an instant', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })
    const context = await ownerContext({ guildId: guild.id })
    const first = await createGatewayIdentification({
      guildId: guild.id,
      identifiedAt: '2099-12-08T00:00:00.000Z',
    })
    const last = await createGatewayIdentification({
      guildId: guild.id,
      identifiedAt: '2099-12-08T00:00:00.000Z',
    })

    await createMessage({
      channelId: channel.id,
      content: 'thanks, that helped',
      discordCreatedAt: '2099-12-09T00:00:00.000Z',
      mentionedDiscordUserIds: [first.botDiscordUserId],
    })
    const answeredTheLastBot = await createMessage({
      channelId: channel.id,
      content: 'thanks, that helped',
      discordCreatedAt: '2099-12-09T00:01:00.000Z',
      mentionedDiscordUserIds: [last.botDiscordUserId],
    })

    const mentions = await fromSuccess(listMentions)(
      { since: '2099-12-09T00:00:00.000Z' },
      context
    )

    expect(mentions.messages.map(({ messageId }) => messageId)).toEqual([
      answeredTheLastBot.id,
    ])
  })

  it('ignores a bot identity another server recorded later', async () => {
    const guild = await createGuild()
    const otherGuild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })
    const context = await ownerContext({ guildId: guild.id })
    const ourBot = await createGatewayIdentification({
      guildId: guild.id,
      identifiedAt: '2099-12-10T00:00:00.000Z',
    })
    const theirBot = await createGatewayIdentification({
      guildId: otherGuild.id,
      identifiedAt: '2099-12-10T01:00:00.000Z',
    })

    await createMessage({
      channelId: channel.id,
      content: 'thanks, that helped',
      discordCreatedAt: '2099-12-11T00:00:00.000Z',
      mentionedDiscordUserIds: [theirBot.botDiscordUserId],
    })
    const answeredOurBot = await createMessage({
      channelId: channel.id,
      content: 'thanks, that helped',
      discordCreatedAt: '2099-12-11T00:01:00.000Z',
      mentionedDiscordUserIds: [ourBot.botDiscordUserId],
    })

    const mentions = await fromSuccess(listMentions)(
      { since: '2099-12-11T00:00:00.000Z' },
      context
    )

    expect(mentions.messages.map(({ messageId }) => messageId)).toEqual([
      answeredOurBot.id,
    ])
  })

  it('says which message a ping answers when the sender left the ping on', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })
    const context = await ownerContext({ guildId: guild.id })
    const asked = await createMessage({
      channelId: channel.id,
      discordCreatedAt: '2099-12-20T00:00:00.000Z',
    })
    const answered = await createMessage({
      channelId: channel.id,
      content: 'on it',
      discordCreatedAt: '2099-12-20T00:01:00.000Z',
      mentionedDiscordUserIds: [context.owner.discordUserId],
      repliedTo: {
        discordChannelId: channel.discordChannelId,
        discordGuildId: guild.discordGuildId,
        discordMessageId: asked.discordMessageId,
      },
    })

    const mentions = await fromSuccess(listMentions)(
      { since: '2099-12-20T00:00:00.000Z' },
      context
    )
    const row = mentions.messages.find(
      ({ messageId }) => messageId === answered.id
    )

    expect(row?.repliedTo).toEqual({
      discordMessageId: asked.discordMessageId,
      jumpUrl: `https://discord.com/channels/${guild.discordGuildId}/${channel.discordChannelId}/${asked.discordMessageId}`,
      messageId: asked.id,
    })
  })

  it('refuses a context that cannot read messages', async () => {
    const guild = await createGuild()
    const context = await ownerContext({ guildId: guild.id })

    const result = await listMentions(
      { since: '2099-01-01T00:00:00.000Z' },
      { ...context, canReadMessages: false }
    )

    expect(result.success).toBe(false)
    if (result.success) throw new Error('expected a failure')
    expect(isContextError(result.errors[0])).toBe(true)
  })
})
