import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:motion_account/src/motion_auth_callback.dart';
import 'package:supabase_flutter/supabase_flutter.dart';

// DEN-GV-39: the deep-link predicate must hand Supabase only a PKCE `code`
// or an error return. An implicit token (access_token, refresh_token, ...)
// in the query or the fragment would otherwise open a session chosen by
// whoever crafted the link (session fixation).

final _redirect = Uri.parse('com.yulalab.ostinato://auth/callback');
const _base = 'com.yulalab.ostinato://auth/callback';
const _tokens =
    'access_token=a&refresh_token=r&expires_in=3600&token_type=bearer';

bool _accepts(String url) => isMotionAuthCallback(Uri.parse(url), _redirect);

http.Response _json(Object body, {int status = 200}) => http.Response(
  jsonEncode(body),
  status,
  headers: {'content-type': 'application/json'},
);

http.Response _user(String id) => _json({
  'id': id,
  'aud': 'authenticated',
  'created_at': '2026-09-24T00:00:00Z',
  'app_metadata': <String, dynamic>{},
});

SupabaseClient _client() => SupabaseClient(
  'https://motion.example.invalid',
  'public-test-key',
  authOptions: const AuthClientOptions(autoRefreshToken: false),
  httpClient: MockClient((request) async {
    if (request.url.path.endsWith('/auth/v1/user')) {
      return _user('00000000-0000-4000-8000-0000000000aa');
    }
    return _json({'message': 'unexpected request'}, status: 500);
  }),
);

void main() {
  group('token-carrying links are rejected', () {
    test('fragment', () {
      expect(_accepts('$_base#$_tokens'), isFalse);
    });

    test('query', () {
      expect(_accepts('$_base?$_tokens'), isFalse);
    });

    test('mixed: a code in the query with tokens in the fragment', () {
      expect(_accepts('$_base?code=x#$_tokens'), isFalse);
    });

    test('mixed: tokens in the query with a code in the fragment', () {
      expect(_accepts('$_base?$_tokens#code=x'), isFalse);
    });

    test('recovery link', () {
      expect(
        _accepts(
          '$_base#access_token=a&refresh_token=r&expires_in=3600'
          '&token_type=bearer&type=recovery',
        ),
        isFalse,
      );
    });

    test('a lone access_token', () {
      expect(_accepts('$_base#access_token=a'), isFalse);
      expect(_accepts('$_base?access_token=a'), isFalse);
    });

    test('provider tokens alone', () {
      expect(_accepts('$_base#provider_token=p'), isFalse);
      expect(_accepts('$_base#provider_refresh_token=p'), isFalse);
    });

    test('a code does not launder a token', () {
      expect(_accepts('$_base?code=abc&access_token=a'), isFalse);
      expect(_accepts('$_base?error=denied&access_token=a'), isFalse);
    });
  });

  group('hostile encodings neither pass nor throw', () {
    test('an encoded parameter name is decoded before the check', () {
      expect(_accepts('$_base#access%5Ftoken=a'), isFalse);
      expect(_accepts('$_base?access%5Ftoken=a&refresh%5Ftoken=r'), isFalse);
    });

    test('a lone expires_in or token_type', () {
      expect(_accepts('$_base#expires_in=3600'), isFalse);
      expect(_accepts('$_base?token_type=bearer'), isFalse);
    });

    test('an empty query in front of a token fragment', () {
      expect(_accepts('$_base?#access_token=a'), isFalse);
    });

    test(
      'invalid UTF-8 or percent escapes return false instead of throwing',
      () {
        expect(_accepts('$_base?code=%FF'), isFalse);
        expect(_accepts('$_base#access_token=%FF'), isFalse);
        // A malformed percent escape is read literally; the property is only
        // that the predicate never throws.
        expect(() => _accepts('$_base?code=abc%zz'), returnsNormally);
      },
    );
  });

  group('PKCE code and error returns are accepted', () {
    test('code in the query', () {
      expect(_accepts('$_base?code=abc123'), isTrue);
    });

    test('error return in the query', () {
      expect(
        _accepts('$_base?error=access_denied&error_code=otp_expired'),
        isTrue,
      );
    });

    test('error return in the fragment', () {
      expect(
        _accepts(
          '$_base#error=access_denied&error_code=otp_expired'
          '&error_description=Email+link+is+invalid',
        ),
        isTrue,
      );
    });
  });

  group('everything else is rejected', () {
    test('no parameters', () {
      expect(_accepts(_base), isFalse);
    });

    test('an empty code', () {
      expect(_accepts('$_base?code='), isFalse);
    });

    test('wrong path, host or scheme', () {
      expect(_accepts('com.yulalab.ostinato://auth/other?code=abc'), isFalse);
      expect(
        _accepts('com.yulalab.ostinato://evil/callback?code=abc'),
        isFalse,
      );
      expect(_accepts('https://auth/callback?code=abc'), isFalse);
    });

    test('another app of the family', () {
      expect(_accepts('com.yulalab.gravita://auth/callback?code=abc'), isFalse);
    });
  });

  group('end to end through the Supabase client', () {
    const link = '$_base#$_tokens';

    test(
      'control: Supabase alone adopts the session from such a link',
      () async {
        final client = _client();
        addTearDown(client.dispose);
        await client.auth.getSessionFromUrl(Uri.parse(link));
        expect(client.auth.currentSession, isNotNull);
      },
    );

    test('the predicate keeps a forged link from opening a session', () async {
      final client = _client();
      addTearDown(client.dispose);
      final uri = Uri.parse(link);
      // Mirrors supabase_flutter's deep-link handler: the predicate decides
      // whether the link reaches getSessionFromUrl at all.
      if (isMotionAuthCallback(uri, _redirect)) {
        await client.auth.getSessionFromUrl(uri);
      }
      expect(client.auth.currentSession, isNull);
    });
  });
}
