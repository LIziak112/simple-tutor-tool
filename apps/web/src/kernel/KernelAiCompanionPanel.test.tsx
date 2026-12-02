import { render, screen, waitFor } from '@testing-library/react';
import { OwnClassKernelClient } from '@ownclass/web-sdk';
import { describe, expect, it } from 'vitest';
import { KernelAiCompanionPanel } from './KernelAiCompanionPanel';

function jsonResponse(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function clientWithChatResult(
  chatResult: Readonly<Record<string, unknown>>,
  chatStatus: number,
): OwnClassKernelClient {
  return new OwnClassKernelClient({
    baseUrl: 'http://kernel.test',
    fetchImpl: async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/api/v3/cognitive/memories')) {
        return jsonResponse(
          {
            ok: true,
            value: { learnerOpaqueId: 'learner-test', memories: [] },
          },
          200,
        );
      }
      if (
        url.endsWith(
          '/api/v3/cognitive/chats/student_wrong_book_companion',
        )
      ) {
        return jsonResponse(chatResult, chatStatus);
      }
      return jsonResponse(
        {
          ok: false,
          error: {
            code: 'CAPABILITY_UNAVAILABLE',
            message: `Unexpected test request: ${url}`,
            retryable: false,
          },
        },
        500,
      );
    },
  });
}

describe('KernelAiCompanionPanel chat history loading', () => {
  it('treats only a missing first transcript as empty history', async () => {
    const client = clientWithChatResult(
      {
        ok: false,
        error: {
          code: 'NOT_FOUND',
          message: '伴学记录不存在。',
          retryable: false,
        },
      },
      404,
    );

    render(
      <KernelAiCompanionPanel
        client={client}
        transcriptId="student_wrong_book_companion"
      />,
    );

    expect(
      await screen.findByText('伴学对话记录（0）'),
    ).toBeInTheDocument();
    expect(screen.queryByText('伴学记录不存在。')).not.toBeInTheDocument();
  });

  it('surfaces non-NOT_FOUND chat failures instead of pretending history is empty', async () => {
    const client = clientWithChatResult(
      {
        ok: false,
        error: {
          code: 'CAPABILITY_UNAVAILABLE',
          message: '认知伴学服务暂时不可用。',
          retryable: true,
        },
      },
      503,
    );

    render(
      <KernelAiCompanionPanel
        client={client}
        transcriptId="student_wrong_book_companion"
      />,
    );

    await waitFor(() => {
      expect(
        screen.getByText('认知伴学服务暂时不可用。'),
      ).toBeInTheDocument();
    });
    expect(screen.getByText('伴学对话记录（0）')).toBeInTheDocument();
  });
});
