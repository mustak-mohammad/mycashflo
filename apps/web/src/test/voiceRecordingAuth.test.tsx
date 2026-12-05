import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import VoicePage from '../pages/VoicePage'
import { voiceApi } from '../api/voice'
import { callsApi } from '../api/calls'
import { customersApi } from '../api/customers'
import { promptsApi } from '../api/prompts'

const mockRoomConnect = vi.fn().mockResolvedValue(undefined)
const mockEnableCamMic = vi.fn().mockResolvedValue(undefined)
const mockRoomDisconnect = vi.fn()

vi.mock('livekit-client', () => ({
  Room: class MockRoom {
    on = vi.fn()
    connect = mockRoomConnect
    disconnect = mockRoomDisconnect
    localParticipant = {
      enableCameraAndMicrophone: mockEnableCamMic,
    }
  },
  RoomEvent: {
    TrackSubscribed: 'trackSubscribed',
  },
  Track: {
    Kind: {
      Audio: 'audio',
    },
  },
  RemoteTrack: class {},
}))

vi.mock('../store/AuthContext', () => ({
  useAuth: () => ({
    user: {
      id: 'user_a_01',
      email: 'agent@acme.in',
      name: 'Agent A',
      role: 'AGENT',
      tenantId: 'tenant_a',
    },
    token: 'mock-access-jwt',
  }),
}))

vi.mock('../api/customers', () => ({
  customersApi: {
    list: vi.fn(),
  },
}))

vi.mock('../api/prompts', () => ({
  promptsApi: {
    list: vi.fn(),
  },
}))

vi.mock('../api/voice', () => ({
  voiceApi: {
    getToken: vi.fn(),
    getInitialGreeting: vi.fn(),
    startRecording: vi.fn(),
    stopRecording: vi.fn(),
    generateSummary: vi.fn(),
    synthesize: vi.fn(),
    processTurn: vi.fn(),
    requestDocumentDelivery: vi.fn(),
    getDocumentDeliveryRequests: vi.fn(),
    getDocumentDeliveryRequest: vi.fn(),
    cancelDocumentDelivery: vi.fn(),
    downloadSignedInvoicePdf: vi.fn(),
  },
}))

vi.mock('../api/calls', () => ({
  callsApi: {
    create: vi.fn(),
    update: vi.fn(),
    uploadRecording: vi.fn(),
    updateOutcome: vi.fn(),
    downloadRecording: vi.fn(),
  },
}))

const mockedCustomersList = vi.mocked(customersApi.list)
const mockedPromptsList = vi.mocked(promptsApi.list)
const mockedGetToken = vi.mocked(voiceApi.getToken)
const mockedGetGreeting = vi.mocked(voiceApi.getInitialGreeting)
const mockedStartRecording = vi.mocked(voiceApi.startRecording)
const mockedStopRecording = vi.mocked(voiceApi.stopRecording)
const mockedGenerateSummary = vi.mocked(voiceApi.generateSummary)
const mockedSynthesize = vi.mocked(voiceApi.synthesize)
const mockedCallsCreate = vi.mocked(callsApi.create)
const mockedCallsUpdate = vi.mocked(callsApi.update)

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('VoicePage C-1 Contract Alignment & Recording Authorization UI', () => {
  beforeEach(() => {
    vi.clearAllMocks()

    mockedCustomersList.mockResolvedValue({
      data: [
        {
          id: 'cust_a1',
          name: 'Acme Traders',
          phone: '+919876543210',
          email: 'billing@acme.in',
          outstandingBalance: 25000,
          currency: 'INR',
          status: 'ACTIVE',
          tenantId: 'tenant_a',
          createdAt: new Date().toISOString(),
        },
      ],
      total: 1,
      page: 1,
      limit: 20,
    })

    mockedPromptsList.mockResolvedValue([])
    mockedSynthesize.mockResolvedValue(new ArrayBuffer(0))
    mockedGetGreeting.mockResolvedValue({
      greeting: 'Namaste! Calling from myCashFlo.',
      callType: 'COLLECTIONS',
      conversationalGoal: 'Confirm invoice payment date',
      customerName: 'Acme Traders',
      outstandingAmount: '25000',
      invoiceNumber: 'INV-001',
      dueDate: '2026-12-01',
      companyName: 'Acme Corp',
    })
    mockedGenerateSummary.mockResolvedValue({
      customerName: 'Acme Traders',
      customerId: 'cust_a1',
      callDateTime: new Date().toISOString(),
      durationSeconds: 5,
      formattedDuration: '0:05',
      callType: 'COLLECTIONS',
      reasonForCall: 'Payment follow-up',
      customerMainResponse: 'Confirmed',
      outcomeCategory: 'OTHER',
      paymentCommitment: 'NONE',
      humanHandoffRequested: false,
      nextAction: 'Follow up',
      shortSummary: 'Call completed with Acme Traders',
    })
  })

  it('passes callSessionId to startRecording & stopRecording and completes via callsApi.update without duplicate creation', async () => {
    const user = userEvent.setup()

    mockedGetToken.mockResolvedValue({
      token: 'lk-jwt-token',
      roomName: 'mcf-tenant_a-cust_a1-room99',
      callSessionId: 'sess_token_99',
      url: 'wss://livekit.test.cloud',
      identity: 'agent-user_a_01',
      name: 'Agent A (AGENT)',
      isMock: false,
      expiresIn: 900,
      role: 'AGENT',
    })

    mockedStartRecording.mockResolvedValue({
      egressId: 'egress_live_99',
      callSessionId: 'sess_token_99',
      roomName: 'mcf-tenant_a-cust_a1-room99',
      status: 'RECORDING',
    })

    mockedStopRecording.mockResolvedValue({
      egressId: 'egress_live_99',
      callSessionId: 'sess_token_99',
      status: 'PROCESSING',
    })

    mockedCallsUpdate.mockResolvedValue({
      id: 'sess_token_99',
      customerId: 'cust_a1',
      agent: { id: 'user_a_01', name: 'Agent A', email: 'agent@acme.in' },
      outcome: 'OTHER',
      startedAt: new Date().toISOString(),
    })

    render(
      <MemoryRouter>
        <VoicePage />
      </MemoryRouter>,
    )

    await waitFor(() => {
      expect(mockedCustomersList).toHaveBeenCalled()
    })

    await user.click(screen.getByRole('button', { name: /start structured voice session/i }))

    await waitFor(() => {
      expect(mockedStartRecording).toHaveBeenCalledWith({
        roomName: 'mcf-tenant_a-cust_a1-room99',
        callSessionId: 'sess_token_99',
      })
    })

    const endButton = await screen.findByRole('button', { name: /end & save call session/i })
    await user.click(endButton)

    await waitFor(() => {
      expect(mockedStopRecording).toHaveBeenCalledWith({
        egressId: 'egress_live_99',
        callSessionId: 'sess_token_99',
      })
    })

    await waitFor(() => {
      expect(mockedCallsUpdate).toHaveBeenCalledWith(
        'sess_token_99',
        expect.objectContaining({
          livekitRoom: 'mcf-tenant_a-cust_a1-room99',
          recordingEgressId: 'egress_live_99',
        }),
      )
    })

    expect(mockedCallsCreate).not.toHaveBeenCalled()
  })

  it('displays a clean UI authorization error when startRecording fails with 403 Forbidden', async () => {
    const user = userEvent.setup()

    mockedGetToken.mockResolvedValue({
      token: 'lk-jwt-token',
      roomName: 'mcf-tenant_a-cust_a1-room100',
      callSessionId: 'sess_token_100',
      url: 'wss://livekit.test.cloud',
      identity: 'agent-user_a_01',
      name: 'Agent A (AGENT)',
      isMock: false,
      expiresIn: 900,
      role: 'AGENT',
    })

    mockedStartRecording.mockRejectedValue({
      response: {
        status: 403,
        data: { message: 'Access denied: call session belongs to another tenant' },
      },
    })

    render(
      <MemoryRouter>
        <VoicePage />
      </MemoryRouter>,
    )

    await waitFor(() => {
      expect(mockedCustomersList).toHaveBeenCalled()
    })

    await user.click(screen.getByRole('button', { name: /start structured voice session/i }))

    await waitFor(() => {
      expect(
        screen.getByText(/Recording authorization denied: Access denied: call session belongs to another tenant/i),
      ).toBeInTheDocument()
    })

    expect(screen.getByRole('button', { name: /end & save call session/i })).toBeEnabled()
  })

  it('prevents AGENT from initiating Quick Calls without an assigned customer', async () => {
    mockedCustomersList.mockResolvedValue({
      data: [],
      total: 0,
      page: 1,
      limit: 20,
    })

    render(
      <MemoryRouter>
        <VoicePage />
      </MemoryRouter>,
    )

    await waitFor(() => {
      expect(
        screen.getByText(/No assigned customers available\. Contact a manager to assign customer accounts before calling\./i),
      ).toBeInTheDocument()
    })

    const startBtn = screen.getByRole('button', { name: /start structured voice session/i })
    expect(startBtn).toBeDisabled()
    expect(mockedGetToken).not.toHaveBeenCalled()
  })

  it('displays 403 authorization error on getToken failure without leaving stale session state', async () => {
    const user = userEvent.setup()

    mockedGetToken.mockRejectedValue({
      response: {
        status: 403,
        data: { message: 'Access denied: You are not assigned to this customer' },
      },
    })

    render(
      <MemoryRouter>
        <VoicePage />
      </MemoryRouter>,
    )

    await waitFor(() => {
      expect(mockedCustomersList).toHaveBeenCalled()
    })

    await user.click(screen.getByRole('button', { name: /start structured voice session/i }))

    await waitFor(() => {
      expect(
        screen.getByText(/Access denied: Access denied: You are not assigned to this customer/i),
      ).toBeInTheDocument()
    })

    expect(mockedStartRecording).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: /start structured voice session/i })).toBeEnabled()
  })

  it('stops late egress with exact callSessionId when call ends before startRecording resolves, without duplicate stops', async () => {
    const user = userEvent.setup()
    const deferredStart = createDeferred<{
      egressId: string
      callSessionId: string
      roomName: string
      status: string
    }>()

    mockedGetToken.mockResolvedValue({
      token: 'lk-jwt-token',
      roomName: 'mcf-tenant_a-cust_a1-race1',
      callSessionId: 'sess_race_1',
      url: 'wss://livekit.test.cloud',
      identity: 'agent-user_a_01',
      name: 'Agent A (AGENT)',
      isMock: false,
      expiresIn: 900,
      role: 'AGENT',
    })
    mockedStartRecording.mockReturnValue(deferredStart.promise)
    mockedStopRecording.mockResolvedValue({
      egressId: 'egress_late_1',
      callSessionId: 'sess_race_1',
      status: 'PROCESSING',
    })
    mockedCallsUpdate.mockResolvedValue({
      id: 'sess_race_1',
      customerId: 'cust_a1',
      agent: { id: 'user_a_01', name: 'Agent A', email: 'agent@acme.in' },
      outcome: 'OTHER',
      startedAt: new Date().toISOString(),
    })

    const { unmount } = render(
      <MemoryRouter>
        <VoicePage />
      </MemoryRouter>,
    )

    await waitFor(() => expect(mockedCustomersList).toHaveBeenCalled())
    await user.click(screen.getByRole('button', { name: /start structured voice session/i }))

    await waitFor(() => {
      expect(mockedStartRecording).toHaveBeenCalledWith({
        roomName: 'mcf-tenant_a-cust_a1-race1',
        callSessionId: 'sess_race_1',
      })
    })

    // End the call BEFORE startRecording resolves
    await user.click(await screen.findByRole('button', { name: /end & save call session/i }))
    await waitFor(() => expect(mockedCallsUpdate).toHaveBeenCalledTimes(1))
    expect(mockedStopRecording).not.toHaveBeenCalled()

    // Now startRecording resolves late -> egress_late_1 must be stopped immediately with sess_race_1
    deferredStart.resolve({
      egressId: 'egress_late_1',
      callSessionId: 'sess_race_1',
      roomName: 'mcf-tenant_a-cust_a1-race1',
      status: 'RECORDING',
    })

    await waitFor(() => {
      expect(mockedStopRecording).toHaveBeenCalledTimes(1)
      expect(mockedStopRecording).toHaveBeenCalledWith({
        egressId: 'egress_late_1',
        callSessionId: 'sess_race_1',
      })
    })

    // Clicking Start New Call (reset) & unmounting must NOT duplicate stopRecording
    await user.click(screen.getByRole('button', { name: /start new call/i }))
    unmount()
    expect(mockedStopRecording).toHaveBeenCalledTimes(1)
  })

  it('prevents stale late startRecording response from overwriting a newer session and handles unmount cleanup safely', async () => {
    const user = userEvent.setup()
    const deferredSess1 = createDeferred<{
      egressId: string
      callSessionId: string
      roomName: string
      status: string
    }>()
    const deferredSess2 = createDeferred<{
      egressId: string
      callSessionId: string
      roomName: string
      status: string
    }>()

    mockedGetToken
      .mockResolvedValueOnce({
        token: 'lk-jwt-1',
        roomName: 'mcf-tenant_a-cust_a1-s1',
        callSessionId: 'sess_1',
        url: 'wss://livekit.test.cloud',
        identity: 'agent-user_a_01',
        name: 'Agent A (AGENT)',
        isMock: false,
        expiresIn: 900,
        role: 'AGENT',
      })
      .mockResolvedValueOnce({
        token: 'lk-jwt-2',
        roomName: 'mcf-tenant_a-cust_a1-s2',
        callSessionId: 'sess_2',
        url: 'wss://livekit.test.cloud',
        identity: 'agent-user_a_01',
        name: 'Agent A (AGENT)',
        isMock: false,
        expiresIn: 900,
        role: 'AGENT',
      })

    mockedStartRecording
      .mockReturnValueOnce(deferredSess1.promise)
      .mockReturnValueOnce(deferredSess2.promise)

    mockedStopRecording.mockResolvedValue({
      egressId: 'egress_ok',
      status: 'PROCESSING',
    })
    mockedCallsUpdate.mockResolvedValue({
      id: 'sess_1',
      customerId: 'cust_a1',
      agent: { id: 'user_a_01', name: 'Agent A', email: 'agent@acme.in' },
      outcome: 'OTHER',
      startedAt: new Date().toISOString(),
    })

    const { unmount } = render(
      <MemoryRouter>
        <VoicePage />
      </MemoryRouter>,
    )

    await waitFor(() => expect(mockedCustomersList).toHaveBeenCalled())

    // Start Session 1, end it while startRecording is pending, and immediately start Session 2
    await user.click(screen.getByRole('button', { name: /start structured voice session/i }))
    await waitFor(() => expect(mockedStartRecording).toHaveBeenCalledTimes(1))
    await user.click(await screen.findByRole('button', { name: /end & save call session/i }))
    await waitFor(() => expect(mockedCallsUpdate).toHaveBeenCalledTimes(1))
    await user.click(screen.getByRole('button', { name: /start new call/i }))
    await user.click(screen.getByRole('button', { name: /start structured voice session/i }))
    await waitFor(() => expect(mockedStartRecording).toHaveBeenCalledTimes(2))

    // Late resolution from Session 1 must stop Session 1's egress WITHOUT overwriting Session 2
    deferredSess1.resolve({
      egressId: 'egress_stale_1',
      callSessionId: 'sess_1',
      roomName: 'mcf-tenant_a-cust_a1-s1',
      status: 'RECORDING',
    })
    await waitFor(() => {
      expect(mockedStopRecording).toHaveBeenCalledWith({
        egressId: 'egress_stale_1',
        callSessionId: 'sess_1',
      })
    })

    // Unmount while Session 2's startRecording is pending, then resolve Session 2 -> safely stops egress_late_2
    unmount()
    deferredSess2.resolve({
      egressId: 'egress_late_2',
      callSessionId: 'sess_2',
      roomName: 'mcf-tenant_a-cust_a1-s2',
      status: 'RECORDING',
    })
    await waitFor(() => {
      expect(mockedStopRecording).toHaveBeenCalledWith({
        egressId: 'egress_late_2',
        callSessionId: 'sess_2',
      })
    })
  })

  it('allows retry after transient stopRecording error, deduplicates concurrent stops, and surfaces stop errors in UI', async () => {
    const user = userEvent.setup()
    const deferredRetry = createDeferred<{ egressId: string; callSessionId?: string; status: string }>()

    mockedGetToken.mockResolvedValue({
      token: 'lk-jwt-retry',
      roomName: 'mcf-tenant_a-cust_a1-retry1',
      callSessionId: 'sess_retry_1',
      url: 'wss://livekit.test.cloud',
      identity: 'agent-user_a_01',
      name: 'Agent A (AGENT)',
      isMock: false,
      expiresIn: 900,
      role: 'AGENT',
    })
    mockedStartRecording.mockResolvedValue({
      egressId: 'egress_retry_1',
      callSessionId: 'sess_retry_1',
      roomName: 'mcf-tenant_a-cust_a1-retry1',
      status: 'RECORDING',
    })
    mockedCallsUpdate.mockResolvedValue({
      id: 'sess_retry_1',
      customerId: 'cust_a1',
      agent: { id: 'user_a_01', name: 'Agent A', email: 'agent@acme.in' },
      outcome: 'OTHER',
      startedAt: new Date().toISOString(),
    })

    // First stop fails transiently (500), second returns in-flight promise for concurrent dedup check
    mockedStopRecording
      .mockRejectedValueOnce({
        response: { status: 500, data: { message: 'Temporary LiveKit gateway timeout' } },
      })
      .mockReturnValueOnce(deferredRetry.promise)

    render(
      <MemoryRouter>
        <VoicePage />
      </MemoryRouter>,
    )

    await waitFor(() => expect(mockedCustomersList).toHaveBeenCalled())
    await user.click(screen.getByRole('button', { name: /start structured voice session/i }))
    await waitFor(() => expect(mockedStartRecording).toHaveBeenCalledTimes(1))

    await user.click(await screen.findByRole('button', { name: /end & save call session/i }))

    await waitFor(() => {
      expect(
        screen.getByText(/Failed to stop recording: Temporary LiveKit gateway timeout/i),
      ).toBeInTheDocument()
    })

    const retryBtn = screen.getByRole('button', { name: /retry stop recording/i })
    await user.click(retryBtn)

    // Clicking Start New Call (handleReset) while retry is still in-flight must NOT fire a duplicate concurrent stopRecording
    await user.click(screen.getByRole('button', { name: /start new call/i }))
    expect(mockedStopRecording).toHaveBeenCalledTimes(2)

    deferredRetry.resolve({ egressId: 'egress_retry_1', callSessionId: 'sess_retry_1', status: 'PROCESSING' })
    await waitFor(() => {
      expect(screen.queryByText(/Failed to stop recording/i)).not.toBeInTheDocument()
    })
  })

  it('surfaces 403 error on stopRecording without marking permanently stopped and isolates late Session 1 stop errors from Session 2', async () => {
    const user = userEvent.setup()
    const deferredSess1Start = createDeferred<{
      egressId: string
      callSessionId: string
      roomName: string
      status: string
    }>()
    const deferredSess2Start = createDeferred<{
      egressId: string
      callSessionId: string
      roomName: string
      status: string
    }>()

    mockedGetToken
      .mockResolvedValueOnce({
        token: 'lk-jwt-s1',
        roomName: 'mcf-tenant_a-cust_a1-s1',
        callSessionId: 'sess_err_1',
        url: 'wss://livekit.test.cloud',
        identity: 'agent-user_a_01',
        name: 'Agent A (AGENT)',
        isMock: false,
        expiresIn: 900,
        role: 'AGENT',
      })
      .mockResolvedValueOnce({
        token: 'lk-jwt-s2',
        roomName: 'mcf-tenant_a-cust_a1-s2',
        callSessionId: 'sess_err_2',
        url: 'wss://livekit.test.cloud',
        identity: 'agent-user_a_01',
        name: 'Agent A (AGENT)',
        isMock: false,
        expiresIn: 900,
        role: 'AGENT',
      })

    mockedStartRecording
      .mockReturnValueOnce(deferredSess1Start.promise)
      .mockReturnValueOnce(deferredSess2Start.promise)

    mockedCallsUpdate.mockResolvedValue({
      id: 'sess_err_1',
      customerId: 'cust_a1',
      agent: { id: 'user_a_01', name: 'Agent A', email: 'agent@acme.in' },
      outcome: 'OTHER',
      startedAt: new Date().toISOString(),
    })

    mockedStopRecording
      .mockRejectedValueOnce({
        response: { status: 500, data: { message: 'Stale Session 1 stop failure' } },
      })
      .mockRejectedValueOnce({
        response: { status: 403, data: { message: 'Forbidden egress stop' } },
      })

    render(
      <MemoryRouter>
        <VoicePage />
      </MemoryRouter>,
    )

    await waitFor(() => expect(mockedCustomersList).toHaveBeenCalled())

    // Start Session 1 -> End -> Start Session 2 before Session 1 startRecording resolves
    await user.click(screen.getByRole('button', { name: /start structured voice session/i }))
    await waitFor(() => expect(mockedStartRecording).toHaveBeenCalledTimes(1))
    await user.click(await screen.findByRole('button', { name: /end & save call session/i }))
    await waitFor(() => expect(mockedCallsUpdate).toHaveBeenCalledTimes(1))
    await user.click(screen.getByRole('button', { name: /start new call/i }))
    await user.click(screen.getByRole('button', { name: /start structured voice session/i }))
    await waitFor(() => expect(mockedStartRecording).toHaveBeenCalledTimes(2))

    // Late resolve of Session 1 triggers stopRecording (which rejects 500), must NOT surface error onto Session 2
    deferredSess1Start.resolve({
      egressId: 'egress_stale_err',
      callSessionId: 'sess_err_1',
      roomName: 'mcf-tenant_a-cust_a1-s1',
      status: 'RECORDING',
    })
    await waitFor(() => expect(mockedStopRecording).toHaveBeenCalledTimes(1))
    expect(screen.queryByText(/Stale Session 1 stop failure/i)).not.toBeInTheDocument()

    // Session 2 starts recording and hits 403 on stopRecording -> surfaced cleanly
    deferredSess2Start.resolve({
      egressId: 'egress_s2',
      callSessionId: 'sess_err_2',
      roomName: 'mcf-tenant_a-cust_a1-s2',
      status: 'RECORDING',
    })
    await user.click(await screen.findByRole('button', { name: /end & save call session/i }))
    await waitFor(() => {
      expect(
        screen.getByText(/Recording authorization denied while stopping: Forbidden egress stop/i),
      ).toBeInTheDocument()
    })
  })

  it('handleReset independently stops both active egress and a distinct pending failed egress without duplicate stops', async () => {
    const user = userEvent.setup()
    const deferredSess1Start = createDeferred<{
      egressId: string
      callSessionId: string
      roomName: string
      status: string
    }>()
    const deferredSess2Start = createDeferred<{
      egressId: string
      callSessionId: string
      roomName: string
      status: string
    }>()

    mockedGetToken
      .mockResolvedValueOnce({
        token: 'lk-jwt-r1',
        roomName: 'mcf-tenant_a-cust_a1-rst1',
        callSessionId: 'sess_rst_1',
        url: 'wss://livekit.test.cloud',
        identity: 'agent-user_a_01',
        name: 'Agent A (AGENT)',
        isMock: false,
        expiresIn: 900,
        role: 'AGENT',
      })
      .mockResolvedValueOnce({
        token: 'lk-jwt-r2',
        roomName: 'mcf-tenant_a-cust_a1-rst2',
        callSessionId: 'sess_rst_2',
        url: 'wss://livekit.test.cloud',
        identity: 'agent-user_a_01',
        name: 'Agent A (AGENT)',
        isMock: false,
        expiresIn: 900,
        role: 'AGENT',
      })

    mockedStartRecording
      .mockReturnValueOnce(deferredSess1Start.promise)
      .mockReturnValueOnce(deferredSess2Start.promise)

    mockedCallsUpdate.mockResolvedValue({
      id: 'sess_rst_1',
      customerId: 'cust_a1',
      agent: { id: 'user_a_01', name: 'Agent A', email: 'agent@acme.in' },
      outcome: 'OTHER',
      startedAt: new Date().toISOString(),
    })

    const deferredSess2Stop = createDeferred<{
      egressId: string
      callSessionId: string
      status: string
    }>()

    // First stop (late Session 1) fails 500 -> leaves egress_rst_pending in pendingStopEgressRef.
    // Second stop (Session 2 active egress) stays in-flight when handleReset is clicked -> egressIdRef is non-null!
    // handleReset must still check pendingStopEgressRef independently and stop egress_rst_pending without duplicating egress_rst_active.
    mockedStopRecording
      .mockRejectedValueOnce({
        response: { status: 500, data: { message: 'Transient error on Session 1' } },
      })
      .mockReturnValueOnce(deferredSess2Stop.promise)
      .mockResolvedValueOnce({ egressId: 'egress_rst_pending', callSessionId: 'sess_rst_1', status: 'PROCESSING' })

    render(
      <MemoryRouter>
        <VoicePage />
      </MemoryRouter>,
    )

    await waitFor(() => expect(mockedCustomersList).toHaveBeenCalled())

    // Start Session 1 -> End -> Reset -> Start Session 2 -> resolve both late starts
    await user.click(screen.getByRole('button', { name: /start structured voice session/i }))
    await waitFor(() => expect(mockedStartRecording).toHaveBeenCalledTimes(1))
    await user.click(await screen.findByRole('button', { name: /end & save call session/i }))
    await waitFor(() => expect(mockedCallsUpdate).toHaveBeenCalledTimes(1))
    await user.click(screen.getByRole('button', { name: /start new call/i }))
    await user.click(screen.getByRole('button', { name: /start structured voice session/i }))
    await waitFor(() => expect(mockedStartRecording).toHaveBeenCalledTimes(2))

    // Late Session 1 start fails transiently when stopped -> sets pendingStopEgressRef to egress_rst_pending
    deferredSess1Start.resolve({
      egressId: 'egress_rst_pending',
      callSessionId: 'sess_rst_1',
      roomName: 'mcf-tenant_a-cust_a1-rst1',
      status: 'RECORDING',
    })
    await waitFor(() => expect(mockedStopRecording).toHaveBeenCalledTimes(1))

    // Session 2 starts recording cleanly -> egressIdRef.current is now 'egress_rst_active'
    deferredSess2Start.resolve({
      egressId: 'egress_rst_active',
      callSessionId: 'sess_rst_2',
      roomName: 'mcf-tenant_a-cust_a1-rst2',
      status: 'RECORDING',
    })
    await waitFor(() => expect(mockedStartRecording).toHaveBeenCalledTimes(2))
    await new Promise((r) => setTimeout(r, 10))

    // End Session 2 (egress_rst_active stop remains in-flight; egressIdRef.current is still set)
    await user.click(await screen.findByRole('button', { name: /end & save call session/i }))
    await waitFor(() => expect(mockedStopRecording).toHaveBeenCalledTimes(2))

    // Trigger handleReset while egressIdRef.current ('egress_rst_active') AND pendingStopEgressRef ('egress_rst_pending') are BOTH set
    await user.click(await screen.findByRole('button', { name: /start new call/i }))

    await waitFor(() => {
      expect(mockedStopRecording).toHaveBeenCalledWith({
        egressId: 'egress_rst_pending',
        callSessionId: 'sess_rst_1',
      })
    })
    // 1 (failed Session 1) + 1 (in-flight Session 2, not duplicated) + 1 (pending Session 1 retry on handleReset)
    expect(mockedStopRecording).toHaveBeenCalledTimes(3)

    deferredSess2Stop.resolve({
      egressId: 'egress_rst_active',
      callSessionId: 'sess_rst_2',
      status: 'PROCESSING',
    })
  })
})
