import Prisma from "../../prisma.js"
import isPublicSlackChannel from "../../is-public-slack-channel.js"
import userIsRestricted from "../../user-is-restricted.js"
import channelIsForbidden from "../../channel-is-forbidden.js"
import openZoomMeeting from '../../open-zoom-meeting.js'
import transcript from '../../transcript.js'
import fetch from 'node-fetch'
import metrics from '../../../metrics.js'
import ensureSlackAuthenticated from '../../ensure-slack-authenticated.js'

// users who get a one-click "join as host" link while we test it in production
const HOST_LINK_TESTER_IDS = ['U022XFD2TML']

// exported for the /api/endpoints/slack dispatcher, which verifies the
// request signature before dispatching here
export const slashZ = async (req, res) => {
  console.log({
    user_id: req.body.user_id,
    channel_id: req.body.channel_id,
    restricted: userIsRestricted(req.body.user_id),
    forbidden: channelIsForbidden(req.body.channel_id)
  })

  if (await userIsRestricted(req.body.user_id)) {
    return fetch(req.body.response_url, {
      method: 'post',
      headers: {
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        response_type: 'ephemeral',
        text: transcript('errors.userIsRestricted')
      })
    })
  }

  if (channelIsForbidden(req.body.channel_id)) {
    return fetch(req.body.response_url, {
      method: 'post',
      headers: {
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        response_type: 'ephemeral',
        text: transcript('errors.channelIsForbidden')
      })
    })
  }

  const loadingSlackPost = await fetch(req.body.response_url, {
    method: 'post',
    headers: {
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      response_type: 'in_channel',
      text: 'A new Zoom Pro meeting was started with /z',
    })
  })

  let meeting
  try {
    meeting = await openZoomMeeting({ creatorSlackID: req.body.user_id })
  } catch (err) {
    metrics.increment("error.no_hosts_available", 1)
    const errorSlackPost = await fetch(req.body.response_url, {
      method: 'post',
      headers: {
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        response_type: 'in_channel',
        text: 'Out of open hosts!',
      })
    })
    throw err
  }
  
  let displayName = req.body.user_name
  
  // now register the call on slack
  const slackCallFields = {
    external_unique_id: meeting.id,
    join_url: meeting.join_url,
    created_by: req.body.user_id,
    date_start: Math.floor(Date.now() / 1000), // Slack works in seconds, Date.now gives ms
    desktop_app_join_url: `zoommtg://zoom.us/join?confno=${meeting.id}&zc=0&pwd=${meeting.encrypted_password}`,
    external_display_id: meeting.id,
    title: `Zoom Pro meeting started by ${displayName}`
  }

  const isMeetingPublic = await isPublicSlackChannel(req.body.channel_id)

  const slackCallResult = await fetch('https://slack.com/api/calls.add', {
    headers: {
      'Authorization': `Bearer ${process.env.SLACK_BOT_USER_OAUTH_ACCESS_TOKEN}`,
      'Content-Type': 'application/json'
    },
    method: 'post',
    body: JSON.stringify(slackCallFields)
  }).then(r => r.json())
  const slackCall = slackCallResult.call

  // & post to slack + db!
  await Prisma.create('meeting', {
    zoomID: '' + meeting.id,
    slackCallID: slackCall.id,
    host: {connect: {
      id: meeting.host.id
    }},
    startedAt: new Date(),
    creatorSlackID: req.body.user_id,
    joinURL: meeting.join_url,
    hostJoinURL: meeting.start_url,
    rawData: JSON.stringify(meeting, null, 2),
    slackChannelID: req.body.channel_id,
    public: isMeetingPublic,
    hostKey: meeting.hostKey
  })

  const slackPostFields = {
    response_type: 'in_channel',
    text: 'A new Zoom Pro meeting was started with /z',
    blocks: [{
      type: 'section',
      text: {
        type: 'mrkdwn',
        text: `After running \`/z\`, you wander the creaky hallways and stumble upon the *${meeting.displayName}*. You try it and the door is unlocked.`
      }
    }, {
      type: 'call',
      call_id: slackCall.id
    }, {
      type: 'section',
      text: {
        type: 'mrkdwn',
        text: `_Psst ${meeting.join_url} is the call link._`
      }
    }]
  }

  if (meeting.password) {
    slackPostFields.blocks.push({
      type: 'section',
      text: {
        type: 'mrkdwn',
        text: `_The meeting password is *${meeting.password}*_.`
      }
    })
  }
  const slackPost = await fetch(req.body.response_url, {
    method: 'post',
    headers: {
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(slackPostFields)
  })

  // start_url contains a token that signs whoever opens it in as the Zoom host,
  // so only ever put it in the ephemeral message
  const showHostLink = HOST_LINK_TESTER_IDS.includes(req.body.user_id) && meeting.start_url
  const hostLinkText = showHostLink
    ? ` Or <${meeting.start_url}|join directly as the host> (don't share this link!).`
    : ''

  await fetch(req.body.response_url, {
    method: 'post',
    headers: {
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      response_type: 'ephemeral',
      text: ':key: You find a golden key',
      blocks: [{
        type: 'section',
        text: {
          type: 'mrkdwn',
          text: `You find a hastily scribbled note on the ground. You find the numbers *${meeting.hostKey}* you can use to <https://support.zoom.us/hc/en-us/articles/205172555-Using-your-host-key#h_8b2de46c-afc6-44ff-a729-eaba6fb49bfa|make yourself the host> of the *${meeting.displayName}*.${hostLinkText}`
        }
      }]
    })
  })
  
  try {

    await fetch('https://slack.com/api/chat.postMessage', {
      method: 'post',
      headers: {
        'Authorization': `Bearer ${process.env.SLACK_BOT_USER_OAUTH_ACCESS_TOKEN}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        "channel": "C02FAFA2JTT", // hardcode channel ID
        "blocks": [
          {
            "type": "section",
            "text": {
              "type": "mrkdwn",
              "text": `*New Zoom Meeting*\nUser: <@${req.body.user_id}> (${req.body.user_id})\nChannel: <#${req.body.channel_id}> (${req.body.channel_id})\nPublic Meeting? ${isMeetingPublic}\nZoom ID: ${meeting.id}`
            },
            "accessory": {
              "type": "image",
              "image_url": "https://cloud-nz8prdq79-hack-club-bot.vercel.app/0image.png",
              "alt_text": "slashz logo"
            }
          },
          {
            "type": "divider"
          }
        ]
      })
    })
    
  } catch (error) { // just in case I completely break /z
    console.error(error);

  }
}

// this file is also mounted directly at /api/endpoints/slack/slash-z by
// routes.js, so it must verify the Slack request signature itself
export default (req, res) => ensureSlackAuthenticated(req, res, () => slashZ(req, res))
